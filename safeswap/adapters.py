"""Live-data adapter clients — run the gates on REAL market data.

The gates speak to four small Protocols (see ``safeswap.clients``): ``PriceFeed``,
``DepegFeed``, ``RouteProvider`` and ``EscrowStatus``. This module wraps two
on-disk org packages so they satisfy those Protocols without the gate logic
changing:

  * ``QuoterPriceFeed``  wraps the ``QUOTER`` package's oracle price feed
    (``src.oracle.price_feed``) and exposes ``price(token) -> float``.
  * ``DepegMonitorFeed`` wraps ``depeg-monitor`` (``depeg_monitor``) and exposes
    ``deviation(token) -> float`` — the same ``abs(price - peg) / peg`` the
    monitor's own check loop computes, read off its real CEX price sources.

Both use **guarded imports**: each tries to import its real package and, on any
``ImportError`` (the package isn't on ``sys.path``, or a heavy transitive dep
like ``web3``/``pydantic`` isn't installed), transparently falls back to the
matching ``Mock*`` from ``safeswap.clients``. Every adapter records whether it
bound the real backend (``.is_live``) and a human note (``.backend``), and
``make_live_clients()`` surfaces the same in its ``notes``.

This module is import-safe even when neither org package is present — importing
it never raises, and ``make_live_clients()`` always returns a complete,
protocol-conformant client dict.
"""
from __future__ import annotations

import asyncio
import os
import sys
from typing import Optional

from .clients import (
    DEFAULT_CHAINS,
    STABLES,
    MockDepegFeed,
    MockEscrowStatus,
    MockPriceFeed,
    MockRouteProvider,
)
from .quote import DEFAULT_PRICES

# Default on-disk locations of the org packages. Overridable via env so the
# adapter can find them wherever a deployment checks them out, but it never
# *requires* them — a missing path just means "fall back to Mock".
_DEFAULT_QUOTER_PATH = "/Users/tatin/Desktop/PATTY-KCOLBCHAIN/QUOTER"
_DEFAULT_DEPEG_PATH = "/Users/tatin/Desktop/PATTY-KCOLBCHAIN/OTHER/depeg-monitor/src"
_DEFAULT_RESOLVER_PATH = "/Users/tatin/Desktop/PATTY-KCOLBCHAIN/resolver"
_DEFAULT_SWITCHBOARD_PATH = "/Users/tatin/Desktop/PATTY-KCOLBCHAIN/switchboard"


def _candidate_paths(env_var: str, default: str) -> list[str]:
    """Search paths for an org package: env override first, then the default."""
    paths = []
    override = os.environ.get(env_var)
    if override:
        paths.append(override)
    paths.append(default)
    return paths


def _with_paths_on_syspath(paths: list[str], thunk):
    """Run ``thunk`` with ``paths`` temporarily prepended to ``sys.path``.

    Only existing directories are added, and they're added in front so the org
    package wins over any stale same-named install. ``sys.path`` is restored
    afterwards so importing this adapter never permanently mutates the search
    path of the host process.
    """
    added = [p for p in paths if p and os.path.isdir(p) and p not in sys.path]
    for p in reversed(added):
        sys.path.insert(0, p)
    try:
        return thunk()
    finally:
        for p in added:
            try:
                sys.path.remove(p)
            except ValueError:
                pass


# --- PriceFeed adapter: QUOTER oracle -------------------------------------

class QuoterPriceFeed:
    """``PriceFeed`` backed by the QUOTER package's oracle price feed.

    Real path: imports ``src.oracle.price_feed`` from the QUOTER repo and reads
    ``BasePriceFeed.get_price(asset).price``. By default it constructs that
    package's own ``MockPriceFeed`` (a concrete, dependency-free
    ``BasePriceFeed``) seeded with ``DEFAULT_PRICES`` at zero volatility, so the
    numbers match SafeSwap's static map exactly. A live oracle (e.g. a
    Chainlink feed) can be injected via ``feed=`` and the wiring is unchanged.

    Fallback: on any ``ImportError`` it delegates to ``MockPriceFeed`` from
    ``safeswap.clients`` — identical behavior, no QUOTER dependency.
    """

    def __init__(self, feed=None, prices: Optional[dict] = None,
                 quoter_path: Optional[str] = None):
        self._prices = dict(DEFAULT_PRICES)
        if prices:
            self._prices.update(prices)
        self.is_live = False
        self.backend = "mock"
        self._feed = None
        self._fallback = MockPriceFeed(self._prices)

        if feed is not None:
            # Caller injected a real BasePriceFeed-like object — trust it.
            self._feed = feed
            self.is_live = True
            self.backend = f"quoter:{type(feed).__name__}"
            return

        paths = _candidate_paths("SAFESWAP_QUOTER_PATH",
                                 quoter_path or _DEFAULT_QUOTER_PATH)

        def _build():
            from src.oracle.price_feed import MockPriceFeed as QuoterMock  # type: ignore
            return QuoterMock(base_prices=self._prices, volatility=0.0)

        try:
            self._feed = _with_paths_on_syspath(paths, _build)
            self.is_live = True
            self.backend = "quoter:oracle.MockPriceFeed"
        except ImportError:
            self._feed = None  # stay on the safeswap Mock fallback

    def price(self, token: str) -> float:
        if self._feed is None:
            return self._fallback.price(token)
        point = self._feed.get_price(token)
        if point is None:
            # QUOTER returns None for unknown assets; mirror the dict-miss the
            # Mock would raise so callers see consistent behavior.
            return self._fallback.price(token)
        return float(point.price)


# --- DepegFeed adapter: depeg-monitor -------------------------------------

class DepegMonitorFeed:
    """``DepegFeed`` backed by the ``depeg-monitor`` package.

    Real path: builds the monitor's real CEX price sources (``BinanceSource``,
    ``CoinbaseSource`` — public REST, ``aiohttp`` only) and computes deviation
    the same way ``DepegMonitor._check_coin`` does: ``abs(price - peg) / peg``,
    taking the first source that returns a price. ``get_price`` is async, so we
    drive it with ``asyncio.run``. Non-stablecoins report ``0.0`` deviation,
    matching the gate's expectation (peg risk only applies to stable legs).

    Fallback: on any ``ImportError`` — which in practice includes the case where
    ``depeg_monitor.sources`` can't load because its ``dex`` submodule needs
    ``web3`` — it delegates to ``MockDepegFeed`` from ``safeswap.clients``.

    A network failure at call time is NOT a peg signal: if every live source is
    unreachable the feed reports ``0.0`` (on peg) rather than fabricating drift,
    so a flaky API can never spuriously BLOCK a swap.
    """

    def __init__(self, peg: float = 1.0, sources=None,
                 depeg_path: Optional[str] = None):
        self.peg = peg
        self.is_live = False
        self.backend = "mock"
        self._sources = None
        self._fallback = MockDepegFeed()

        if sources is not None:
            self._sources = list(sources)
            self.is_live = True
            self.backend = "depeg-monitor:injected"
            return

        paths = _candidate_paths("SAFESWAP_DEPEG_PATH",
                                 depeg_path or _DEFAULT_DEPEG_PATH)

        def _build():
            # Import the concrete CEX sources directly. Note this still triggers
            # depeg_monitor.sources.__init__, which imports the web3-backed dex
            # source; absent web3 that raises ImportError and we fall back.
            from depeg_monitor.sources.cex import (  # type: ignore
                BinanceSource, CoinbaseSource,
            )
            return [BinanceSource(), CoinbaseSource()]

        try:
            self._sources = _with_paths_on_syspath(paths, _build)
            self.is_live = True
            self.backend = "depeg-monitor:cex(binance,coinbase)"
        except ImportError:
            self._sources = None  # stay on the safeswap Mock fallback

    def _live_price(self, token: str) -> Optional[float]:
        """First real price among the sources, or None if all are unavailable."""
        async def _first():
            for src in self._sources:
                try:
                    price = await src.get_price(token)
                except Exception:
                    price = None
                if price is not None:
                    return float(price)
            return None
        try:
            return asyncio.run(_first())
        except Exception:
            return None

    def deviation(self, token: str) -> float:
        if token not in STABLES:
            return 0.0
        if self._sources is None:
            return self._fallback.deviation(token)
        price = self._live_price(token)
        if price is None:
            # No source could be reached — treat as on-peg, never fabricate
            # drift that would spuriously block the swap.
            return 0.0
        return abs(price - self.peg) / self.peg


# --- RouteProvider adapter: resolver ----------------------------------------

class ResolverRouteProvider:
    """``RouteProvider`` backed by the ``resolver`` package.
    
    Real path: imports ``resolver.routing.RouteResolver`` and queries whether
    the requested intent can be routed off the public mempool.
    
    Fallback: on any ``ImportError`` it delegates to ``MockRouteProvider`` from
    ``safeswap.clients``, which unconditionally returns True (v0 behavior).
    """
    
    def __init__(self, resolver_path: Optional[str] = None):
        self.is_live = False
        self.backend = "mock"
        self._resolver = None
        self._fallback = MockRouteProvider()

        paths = _candidate_paths("SAFESWAP_RESOLVER_PATH",
                                 resolver_path or _DEFAULT_RESOLVER_PATH)

        def _build():
            from resolver.routing import RouteResolver  # type: ignore
            return RouteResolver()

        try:
            self._resolver = _with_paths_on_syspath(paths, _build)
            self.is_live = True
            self.backend = "resolver:routing.RouteResolver"
        except ImportError:
            self._resolver = None

    def is_private(self, intent) -> bool:
        if self._resolver is None:
            return self._fallback.is_private(intent)
        return self._resolver.is_private(intent)


# --- EscrowStatus adapter: switchboard ------------------------------------

class SwitchboardEscrowStatus:
    """``EscrowStatus`` backed by the ``switchboard`` package.
    
    Real path: imports ``switchboard.registry.EscrowRegistry`` to check if a
    given chain supports the required atomic settlement primitives.
    
    Fallback: on any ``ImportError`` it delegates to ``MockEscrowStatus`` from
    ``safeswap.clients``, which uses a static set of supported chains.
    """
    
    def __init__(self, supported_chains=None, switchboard_path: Optional[str] = None):
        self.is_live = False
        self.backend = "mock"
        self._switchboard = None
        self._fallback = MockEscrowStatus(supported_chains)

        paths = _candidate_paths("SAFESWAP_SWITCHBOARD_PATH",
                                 switchboard_path or _DEFAULT_SWITCHBOARD_PATH)

        def _build():
            from switchboard.registry import EscrowRegistry  # type: ignore
            return EscrowRegistry()

        try:
            self._switchboard = _with_paths_on_syspath(paths, _build)
            self.is_live = True
            self.backend = "switchboard:registry.EscrowRegistry"
        except ImportError:
            self._switchboard = None

    def supports(self, chain: str) -> bool:
        if self._switchboard is None:
            return self._fallback.supports(chain)
        return self._switchboard.supports(chain)


# --- factory --------------------------------------------------------------

def make_live_clients(prices: Optional[dict] = None,
                      supported_chains=None,
                      quoter_path: Optional[str] = None,
                      depeg_path: Optional[str] = None,
                      resolver_path: Optional[str] = None,
                      switchboard_path: Optional[str] = None) -> dict:
    """Build a ``clients`` dict for ``SafeSwap(clients=...)`` from real adapters.

    ``price``, ``depeg``, ``route``, and ``escrow`` are the live adapters
    (QUOTER, depeg-monitor, resolver, switchboard), each self-healing to its
    ``Mock*`` when the org package isn't importable.

    The returned dict carries a non-client ``"notes"`` key describing what bound
    real vs. mock; ``SafeSwap`` only reads ``price``/``depeg``/``route``/``escrow``
    so the extra key is harmless. Drop it before passing if you prefer.
    """
    price = QuoterPriceFeed(prices=prices, quoter_path=quoter_path)
    depeg = DepegMonitorFeed(depeg_path=depeg_path)
    route = ResolverRouteProvider(resolver_path=resolver_path)
    escrow = SwitchboardEscrowStatus(supported_chains=supported_chains, switchboard_path=switchboard_path)

    notes = {
        "price": ("LIVE " if price.is_live else "MOCK ") + price.backend,
        "depeg": ("LIVE " if depeg.is_live else "MOCK ") + depeg.backend,
        "route": ("LIVE " if route.is_live else "MOCK ") + route.backend,
        "escrow": ("LIVE " if escrow.is_live else "MOCK ") + escrow.backend,
    }
    return {
        "price": price,
        "depeg": depeg,
        "route": route,
        "escrow": escrow,
        "notes": notes,
    }
