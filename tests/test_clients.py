"""Pluggable data-source contract (TDD).

Gates read live state through injected clients (PriceFeed, DepegFeed,
RouteProvider, EscrowStatus). The Mock* set reproduces v0 SAFE behavior, and
swapping in a hostile client must flip the matching gate to BLOCKED.
"""
import pytest
from safeswap import SafeSwap, SwapIntent
from safeswap.clients import (
    PriceFeed, DepegFeed, RouteProvider, EscrowStatus,
    MockPriceFeed, MockDepegFeed, MockRouteProvider, MockEscrowStatus,
)
from safeswap.quote import DEFAULT_PRICES
from safeswap.orchestrator import DEFAULT_CHAINS


def intent(**kw):
    d = dict(
        from_chain="Ethereum", from_token="ETH", amount=1.0,
        to_chain="Base", to_token="USDC", max_slippage_bps=50,
    )
    d.update(kw)
    return SwapIntent(**d)


# --- protocol shape -------------------------------------------------------

def test_mocks_satisfy_their_protocols():
    # runtime_checkable Protocols — Mock* must structurally implement them
    assert isinstance(MockPriceFeed(), PriceFeed)
    assert isinstance(MockDepegFeed(), DepegFeed)
    assert isinstance(MockRouteProvider(), RouteProvider)
    assert isinstance(MockEscrowStatus(), EscrowStatus)


def test_mock_price_feed_reproduces_default_prices():
    pf = MockPriceFeed()
    for token, px in DEFAULT_PRICES.items():
        assert pf.price(token) == px


def test_mock_depeg_feed_reports_stables_on_peg():
    df = MockDepegFeed()
    for stable in ("USDC", "USDT", "DAI"):
        assert df.deviation(stable) == pytest.approx(0.0)


def test_mock_route_provider_is_private():
    assert MockRouteProvider().is_private(intent()) is True


def test_mock_escrow_supports_default_chains():
    es = MockEscrowStatus()
    for chain in DEFAULT_CHAINS:
        assert es.supports(chain) is True
    assert es.supports("Dogecoin") is False


# --- the Mock set reproduces v0 SAFE behavior -----------------------------

def test_mock_clients_reproduce_v0_safe_behavior():
    ss = SafeSwap(clients=dict(
        price=MockPriceFeed(),
        depeg=MockDepegFeed(),
        route=MockRouteProvider(),
        escrow=MockEscrowStatus(),
    ))
    plan = ss.plan(intent(amount=2.0))
    assert plan.safe is True
    assert plan.verdict == "SAFE"
    assert [g.name for g in plan.gates] == [
        "simulate", "depeg", "slippage", "private-route", "atomic-settle",
    ]
    assert all(g.passed for g in plan.gates)


def test_default_construction_uses_mocks_and_is_safe():
    # no clients passed -> defaults to the Mock* set -> v0 SAFE behavior
    plan = SafeSwap().plan(intent())
    assert plan.safe is True
    assert all(g.passed for g in plan.gates)


# --- hostile clients flip the matching gate -------------------------------

class OffPegDepeg:
    """USDC is 3% off peg; everything else on peg."""
    def deviation(self, token: str) -> float:
        return 0.03 if token == "USDC" else 0.0


def test_offpeg_depeg_feed_blocks_depeg_gate():
    ss = SafeSwap(clients=dict(depeg=OffPegDepeg()))
    plan = ss.plan(intent())  # ETH -> USDC, USDC is a stable leg
    assert plan.safe is False
    assert plan.verdict == "BLOCKED"
    # short-circuits at depeg: simulate ran, depeg failed, rest never ran
    assert [g.name for g in plan.gates] == ["simulate", "depeg"]
    assert plan.gates[-1].name == "depeg" and plan.gates[-1].passed is False
    assert "peg" in plan.gates[-1].detail.lower()


class PublicRoute:
    """Route is NOT private — exposed to the public mempool."""
    def is_private(self, intent) -> bool:
        return False


def test_public_route_provider_blocks_private_route_gate():
    ss = SafeSwap(clients=dict(route=PublicRoute()))
    plan = ss.plan(intent())
    assert plan.safe is False
    assert plan.verdict == "BLOCKED"
    blocked = [g for g in plan.gates if not g.passed]
    assert blocked and blocked[0].name == "private-route"


class NoEscrow:
    def supports(self, chain: str) -> bool:
        return False


def test_no_escrow_status_blocks_atomic_gate():
    ss = SafeSwap(clients=dict(escrow=NoEscrow()))
    plan = ss.plan(intent())
    assert plan.safe is False
    atomic = [g for g in plan.gates if g.name == "atomic-settle"]
    assert atomic and atomic[0].passed is False


# --- a custom PriceFeed flows into the quote ------------------------------

class FixedPriceFeed:
    def price(self, token: str) -> float:
        return {"ETH": 4000.0, "USDC": 1.0}[token]


def test_custom_price_feed_drives_the_quote():
    ss = SafeSwap(clients=dict(price=FixedPriceFeed()))
    plan = ss.plan(intent(amount=1.0))  # 1 ETH @ $4000 -> USDC, minus 0.1% fee
    assert plan.quote.amount_out == pytest.approx(4000 * 0.999, rel=1e-9)


# --- back-compat: legacy kwargs still work alongside clients --------------

def test_legacy_prices_kwarg_still_drives_depeg_and_quote():
    ss = SafeSwap(prices={"ETH": 3400, "USDC": 0.97, "USDT": 1.0, "DAI": 1.0, "WBTC": 96000})
    plan = ss.plan(intent())
    assert plan.safe is False
    assert plan.gates[-1].name == "depeg" and plan.gates[-1].passed is False


def test_legacy_realized_slippage_kwarg_still_blocks():
    ss = SafeSwap(realized_slippage_bps=120)
    plan = ss.plan(intent(max_slippage_bps=50))
    assert plan.safe is False
    blocked = [g for g in plan.gates if not g.passed]
    assert blocked and blocked[0].name == "slippage"
