"""Live-data adapters (integration #11).

The adapters wrap two org packages (QUOTER, depeg-monitor) so they satisfy the
gate Protocols, with a guarded import that falls back to the Mock* set when a
package isn't importable. These tests assert:

  * make_live_clients() returns protocol-conformant price/depeg/route/escrow;
  * fallback-to-mock works when a package is absent (forced via a bogus path);
  * if a real package *does* import, a smoke test runs against it;
  * the adapters plug into SafeSwap and reproduce a sane verdict.
"""
import asyncio
import importlib.util

import pytest

from safeswap import SafeSwap, SwapIntent
from safeswap.adapters import (
    DepegMonitorFeed,
    QuoterPriceFeed,
    ResolverRouteProvider,
    SwitchboardEscrowStatus,
    make_live_clients,
)
from safeswap.clients import (
    DepegFeed,
    EscrowStatus,
    PriceFeed,
    RouteProvider,
)
from safeswap.quote import DEFAULT_PRICES


# --- helpers --------------------------------------------------------------

def intent(**kw):
    d = dict(
        from_chain="Ethereum", from_token="ETH", amount=1.0,
        to_chain="Base", to_token="USDC", max_slippage_bps=50,
    )
    d.update(kw)
    return SwapIntent(**d)


def _can_import(module: str) -> bool:
    """Best-effort check that a module's full import chain is satisfiable.

    Importing under a temporarily-extended sys.path is what the adapter does;
    here we just probe whether the adapter ended up live. We rely on the
    adapter's own .is_live rather than re-implementing the path juggling.
    """
    return importlib.util.find_spec(module) is not None


# --- make_live_clients shape & protocol conformance -----------------------

def test_make_live_clients_returns_all_keys():
    clients = make_live_clients()
    for key in ("price", "depeg", "route", "escrow"):
        assert key in clients, f"missing client key {key!r}"
    # a human-readable notes map is included and covers every client
    assert set(clients["notes"]) == {"price", "depeg", "route", "escrow"}


def test_make_live_clients_are_protocol_conformant():
    clients = make_live_clients()
    assert isinstance(clients["price"], PriceFeed)
    assert isinstance(clients["depeg"], DepegFeed)
    assert isinstance(clients["route"], RouteProvider)
    assert isinstance(clients["escrow"], EscrowStatus)


def test_make_live_clients_plugs_into_safeswap():
    clients = make_live_clients()
    # SafeSwap reads only the four client keys; the extra notes key is harmless.
    ss = SafeSwap(clients={k: clients[k] for k in ("price", "depeg", "route", "escrow")})
    plan = ss.plan(intent(amount=2.0))
    # route/escrow are Mock (private + default chains), price feeds the quote.
    # depeg may be live or mock; either way ETH->USDC on Base should clear the
    # non-peg gates. We assert the pipeline ran end to end and produced a quote.
    assert plan.quote.amount_out > 0
    names = [g.name for g in plan.gates]
    assert names[0] == "simulate"


def test_notes_label_each_client_live_or_mock():
    notes = make_live_clients()["notes"]
    for key, label in notes.items():
        assert label.startswith("LIVE ") or label.startswith("MOCK "), (key, label)


# --- price adapter: conformance + value behavior --------------------------

def test_quoter_price_feed_is_protocol_conformant():
    assert isinstance(QuoterPriceFeed(), PriceFeed)


def test_quoter_price_feed_returns_default_prices():
    # Whether live (QUOTER MockPriceFeed seeded at zero volatility) or fallback
    # (safeswap MockPriceFeed), the configured prices come back exactly.
    pf = QuoterPriceFeed()
    for token, px in DEFAULT_PRICES.items():
        assert pf.price(token) == pytest.approx(px)


def test_quoter_price_feed_accepts_price_overrides():
    pf = QuoterPriceFeed(prices={"ETH": 4000.0})
    assert pf.price("ETH") == pytest.approx(4000.0)
    assert pf.price("USDC") == pytest.approx(1.0)


def test_quoter_price_feed_drives_the_quote():
    ss = SafeSwap(clients=dict(price=QuoterPriceFeed(prices={"ETH": 4000.0})))
    plan = ss.plan(intent(amount=1.0))  # 1 ETH @ $4000 -> USDC, minus 0.1% fee
    assert plan.quote.amount_out == pytest.approx(4000 * 0.999, rel=1e-9)


# --- depeg adapter: conformance + value behavior --------------------------

def test_depeg_monitor_feed_is_protocol_conformant():
    assert isinstance(DepegMonitorFeed(), DepegFeed)


def test_depeg_feed_non_stablecoin_is_zero():
    # Non-stable legs carry no peg risk; never touches the network.
    assert DepegMonitorFeed().deviation("ETH") == 0.0


def test_depeg_feed_injected_sources_compute_deviation():
    # Inject a fake monitor-style PriceSource (async get_price) to exercise the
    # real deviation path deterministically without hitting the network.
    class FakeSource:
        name = "fake"

        def __init__(self, price):
            self._price = price

        async def get_price(self, symbol):
            return self._price

    # USDC trading at 0.97 -> 3% off the $1 peg.
    feed = DepegMonitorFeed(sources=[FakeSource(0.97)])
    assert feed.is_live is True
    assert feed.deviation("USDC") == pytest.approx(0.03, rel=1e-9)


def test_depeg_feed_unreachable_sources_report_on_peg():
    # If every source errors/returns None we must NOT fabricate drift, or a
    # flaky API would spuriously BLOCK swaps. Report 0.0 (on peg).
    class DeadSource:
        name = "dead"

        async def get_price(self, symbol):
            raise RuntimeError("network down")

    feed = DepegMonitorFeed(sources=[DeadSource()])
    assert feed.deviation("USDC") == 0.0


def test_offpeg_injected_depeg_blocks_the_swap():
    # End to end: an off-peg live reading flips the depeg gate to BLOCKED.
    class FakeSource:
        async def get_price(self, symbol):
            return 0.95  # 5% off peg

    feed = DepegMonitorFeed(sources=[FakeSource()])
    ss = SafeSwap(clients=dict(depeg=feed))
    plan = ss.plan(intent())  # ETH -> USDC (stable leg)
    assert plan.safe is False
    assert plan.gates[-1].name == "depeg" and plan.gates[-1].passed is False


# --- route adapter: conformance + value behavior --------------------------

def test_resolver_route_provider_is_protocol_conformant():
    assert isinstance(ResolverRouteProvider(), RouteProvider)


def test_resolver_route_provider_falls_back_to_mock_when_path_is_bogus():
    rp = ResolverRouteProvider(resolver_path="/nonexistent/safeswap-resolver-xyz")
    assert isinstance(rp, RouteProvider)
    # Mock fallback => all routes are private (True)
    assert rp.is_private(intent()) is True


# --- escrow adapter: conformance + value behavior -------------------------

def test_switchboard_escrow_status_is_protocol_conformant():
    assert isinstance(SwitchboardEscrowStatus(), EscrowStatus)


def test_switchboard_escrow_status_falls_back_to_mock_when_path_is_bogus():
    es = SwitchboardEscrowStatus(switchboard_path="/nonexistent/safeswap-switchboard-xyz")
    assert isinstance(es, EscrowStatus)
    # Mock fallback => supports DEFAULT_CHAINS, so Ethereum is supported, Dogecoin is not
    assert es.supports("Ethereum") is True
    assert es.supports("Dogecoin") is False


# --- fallback-to-mock when a package is absent ----------------------------

def test_quoter_falls_back_to_mock_when_path_is_bogus():
    # Pointing at a non-existent dir guarantees the guarded import can't find
    # QUOTER -> the adapter must fall back to the safeswap Mock, not raise.
    pf = QuoterPriceFeed(prices={"ETH": 1234.0},
                         quoter_path="/nonexistent/safeswap-quoter-xyz")
    assert isinstance(pf, PriceFeed)
    # Values still correct via the Mock fallback.
    assert pf.price("ETH") == pytest.approx(1234.0)


def test_depeg_falls_back_to_mock_when_path_is_bogus():
    feed = DepegMonitorFeed(depeg_path="/nonexistent/safeswap-depeg-xyz")
    assert isinstance(feed, DepegFeed)
    # Mock fallback => stables on peg (DEFAULT_PRICES), deviation 0.
    assert feed.deviation("USDC") == pytest.approx(0.0)


def test_import_safe_with_no_packages(monkeypatch):
    # Even with sys.path scrubbed of any chance to find the org packages,
    # constructing the adapters and the client set must never raise.
    monkeypatch.setenv("SAFESWAP_QUOTER_PATH", "/nonexistent/q")
    monkeypatch.setenv("SAFESWAP_DEPEG_PATH", "/nonexistent/d")
    monkeypatch.setenv("SAFESWAP_RESOLVER_PATH", "/nonexistent/r")
    monkeypatch.setenv("SAFESWAP_SWITCHBOARD_PATH", "/nonexistent/s")
    clients = make_live_clients()
    assert isinstance(clients["price"], PriceFeed)
    assert isinstance(clients["depeg"], DepegFeed)
    assert isinstance(clients["route"], RouteProvider)
    assert isinstance(clients["escrow"], EscrowStatus)


# --- smoke test against the REAL packages, when importable ----------------

def test_real_quoter_smoke_if_available():
    # QUOTER's oracle module only needs the stdlib, so in this repo layout it
    # usually binds live. If it didn't bind (path missing), skip rather than
    # fail — the fallback path is covered above.
    pf = QuoterPriceFeed()
    if not pf.is_live:
        pytest.skip("QUOTER oracle not importable in this environment")
    assert "quoter" in pf.backend
    # Real backend returns a finite, positive price for a known asset.
    px = pf.price("ETH")
    assert px > 0 and px == pytest.approx(DEFAULT_PRICES["ETH"])


def test_real_depeg_smoke_if_available():
    # depeg-monitor's CEX sources need aiohttp and, via the sources package
    # __init__, web3. If that chain isn't satisfiable the adapter is on the
    # Mock fallback and we skip the live smoke test.
    feed = DepegMonitorFeed()
    if not feed.is_live:
        pytest.skip("depeg-monitor sources not importable in this environment")
    assert feed.backend.startswith("depeg-monitor")
    # Real sources are monitor PriceSource instances with an async get_price.
    for src in feed._sources:
        assert hasattr(src, "get_price")
        assert asyncio.iscoroutinefunction(src.get_price)
    # deviation() must return a finite non-negative float (or 0.0 if the public
    # APIs are unreachable from this host — never raise).
    dev = feed.deviation("USDC")
    assert dev >= 0.0


def test_real_resolver_smoke_if_available():
    rp = ResolverRouteProvider()
    if not rp.is_live:
        pytest.skip("resolver not importable in this environment")
    assert rp.backend.startswith("resolver")
    # check that is_private does not raise
    res = rp.is_private(intent())
    assert isinstance(res, bool)


def test_real_switchboard_smoke_if_available():
    es = SwitchboardEscrowStatus()
    if not es.is_live:
        pytest.skip("switchboard not importable in this environment")
    assert es.backend.startswith("switchboard")
    # check that supports does not raise
    res = es.supports("Ethereum")
    assert isinstance(res, bool)
