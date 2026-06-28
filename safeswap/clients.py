"""Pluggable data sources behind the safety gates.

The gates don't read static dicts anymore — they ask clients. Each client is a
small typing.Protocol so a real implementation (an oracle, a relay, an escrow
registry) can drop in without touching gate logic. The Mock* set reproduces the
v0 behavior exactly: DEFAULT_PRICES, stables on peg, every route private, and
the default escrow-capable chains.
"""
from typing import Protocol, runtime_checkable

from .quote import DEFAULT_PRICES

STABLES = {"USDC", "USDT", "DAI"}


# --- protocols ------------------------------------------------------------

@runtime_checkable
class PriceFeed(Protocol):
    """USD price of a token. Drives the quote and the depeg deviation."""
    def price(self, token: str) -> float: ...


@runtime_checkable
class DepegFeed(Protocol):
    """How far a stablecoin has drifted from its $1 peg, as a fraction
    (0.03 == 3% off peg)."""
    def deviation(self, token: str) -> float: ...


@runtime_checkable
class RouteProvider(Protocol):
    """Whether the swap can be routed off the public mempool (unsandwichable)."""
    def is_private(self, intent) -> bool: ...


@runtime_checkable
class EscrowStatus(Protocol):
    """Whether a chain has escrow capability for atomic both-or-neither settle."""
    def supports(self, chain: str) -> bool: ...


# --- mock implementations (reproduce v0 behavior) -------------------------

DEFAULT_CHAINS = {"Ethereum", "Base", "Arbitrum", "Optimism", "Polygon", "Solana"}


class MockPriceFeed:
    """Static price map. Defaults to DEFAULT_PRICES; accepts overrides so the
    legacy `prices=` kwarg keeps driving the quote."""

    def __init__(self, prices: dict | None = None):
        self.prices = dict(DEFAULT_PRICES)
        if prices:
            self.prices.update(prices)

    def price(self, token: str) -> float:
        return self.prices[token]


class MockDepegFeed:
    """Deviation derived from a price map: |price - 1.0| for stablecoins, 0 for
    everything else. With DEFAULT_PRICES every stable sits exactly on peg, so v0
    behavior is reproduced; pass a depegged `prices=` map to report drift."""

    def __init__(self, prices: dict | None = None):
        self.prices = dict(DEFAULT_PRICES)
        if prices:
            self.prices.update(prices)

    def deviation(self, token: str) -> float:
        if token not in STABLES:
            return 0.0
        return abs(self.prices[token] - 1.0)


class MockRouteProvider:
    """Every route is private — matches the v0 private_route_gate."""

    def is_private(self, intent) -> bool:
        return True


class MockEscrowStatus:
    """Escrow-capable on the default chain set; accepts overrides so the legacy
    `supported_chains=` kwarg keeps driving the atomic gate."""

    def __init__(self, supported_chains=None):
        self.supported_chains = (
            set(supported_chains) if supported_chains is not None else set(DEFAULT_CHAINS)
        )

    def supports(self, chain: str) -> bool:
        return chain in self.supported_chains
