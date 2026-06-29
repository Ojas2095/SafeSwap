"""Universal connector layer contract — written before the implementation (TDD).

A Connector ingests an external quote/liquidity/bridge API and normalizes it to
SafeSwap's shape: each connector reports a `name`, a `kind`
(aggregator|bridge|cex), whether it `supports(intent)`, and a `quote(intent)`
returning a dict with an out amount and a fee. A ConnectorRegistry registers
connectors, lists them, finds the best quote across all of them (highest out
amount), and `route`s an intent to the winning connector.

MockAggregator is deterministic for tests. The HTTP connectors (ZeroEx, OneInch,
LiFi, Socket) carry their real endpoint shapes but are import-safe and no-op
gracefully offline — constructing them never raises and, with no network, they
report unsupported / yield no quote rather than blowing up.
"""
import pytest

from safeswap import SwapIntent
from safeswap.connectors import (
    Connector,
    ConnectorRegistry,
    MockAggregator,
    ZeroEx,
    OneInch,
    LiFi,
    Socket,
    make_default_registry,
)


def intent(**kw):
    d = dict(
        from_chain="Ethereum", from_token="ETH", amount=1.0,
        to_chain="Ethereum", to_token="USDC", max_slippage_bps=50,
    )
    d.update(kw)
    return SwapIntent(**d)


def cross_chain_intent(**kw):
    d = dict(
        from_chain="Ethereum", from_token="ETH", amount=1.0,
        to_chain="Base", to_token="USDC", max_slippage_bps=50,
    )
    d.update(kw)
    return SwapIntent(**d)


# --- Connector protocol shape ---------------------------------------------

def test_mock_aggregator_satisfies_connector_protocol():
    # runtime_checkable Protocol — MockAggregator must structurally implement it.
    c = MockAggregator(name="mock-a", out=100.0, fee=0.1)
    assert isinstance(c, Connector)
    assert c.name == "mock-a"
    assert c.kind in ("aggregator", "bridge", "cex")


def test_mock_aggregator_quote_shape():
    c = MockAggregator(name="mock-a", out=123.0, fee=0.5)
    q = c.quote(intent())
    assert q["out"] == pytest.approx(123.0)
    assert q["fee"] == pytest.approx(0.5)
    # the connector identifies itself in the quote so routing can attribute it
    assert q["connector"] == "mock-a"
    assert q["kind"] == "aggregator"


def test_mock_aggregator_is_deterministic():
    c = MockAggregator(name="mock-a", out=77.0, fee=0.25)
    assert c.quote(intent())["out"] == c.quote(intent())["out"]


# --- registry: register + list -------------------------------------------

def test_registry_register_and_list():
    reg = ConnectorRegistry()
    a = MockAggregator(name="agg-1", out=100.0, fee=0.1)
    b = MockAggregator(name="agg-2", out=200.0, fee=0.2)
    reg.register(a)
    reg.register(b)
    names = [c.name for c in reg.list()]
    assert names == ["agg-1", "agg-2"]


# --- registry: best quote picks the highest out amount --------------------

def test_registry_best_quote_picks_highest_out():
    reg = ConnectorRegistry()
    reg.register(MockAggregator(name="cheap", out=95.0, fee=0.5))
    reg.register(MockAggregator(name="best", out=99.0, fee=0.1))
    reg.register(MockAggregator(name="mid", out=97.0, fee=0.3))
    best = reg.best_quote(intent())
    assert best["connector"] == "best"
    assert best["out"] == pytest.approx(99.0)


def test_registry_route_returns_winning_connector_and_quote():
    reg = ConnectorRegistry()
    reg.register(MockAggregator(name="loser", out=10.0, fee=0.0))
    winner = MockAggregator(name="winner", out=42.0, fee=0.0)
    reg.register(winner)
    chosen, q = reg.route(intent())
    assert chosen is winner
    assert q["out"] == pytest.approx(42.0)
    assert q["connector"] == "winner"


def test_registry_best_quote_none_when_no_supporting_connector():
    reg = ConnectorRegistry()
    # An aggregator that only supports same-chain swaps, asked a cross-chain one.
    reg.register(MockAggregator(name="agg", out=100.0, fee=0.1,
                                supports_cross_chain=False))
    assert reg.best_quote(cross_chain_intent()) is None
    assert reg.route(cross_chain_intent()) == (None, None)


# --- a bridge connector is chosen for a cross-chain intent ----------------

def test_bridge_connector_chosen_for_cross_chain_intent():
    reg = ConnectorRegistry()
    # Same-chain aggregator: better price, but cannot bridge.
    reg.register(MockAggregator(name="dex", out=1000.0, fee=0.0,
                                supports_cross_chain=False))
    # Bridge: worse price, but it is the only one that supports the cross leg.
    reg.register(MockAggregator(name="bridge", kind="bridge", out=980.0, fee=2.0,
                                supports_cross_chain=True))
    chosen, q = reg.route(cross_chain_intent())
    assert chosen.name == "bridge"
    assert chosen.kind == "bridge"
    assert q["kind"] == "bridge"


def test_aggregator_does_not_support_cross_chain_by_default():
    # An aggregator (same-chain DEX) should not claim a cross-chain intent.
    agg = MockAggregator(name="dex", out=100.0, fee=0.1, supports_cross_chain=False)
    assert agg.supports(intent()) is True              # same-chain ok
    assert agg.supports(cross_chain_intent()) is False  # cross-chain refused


# --- HTTP connectors import safely and no-op offline ----------------------

@pytest.mark.parametrize("cls", [ZeroEx, OneInch, LiFi, Socket])
def test_http_connector_constructs_without_network(cls):
    # Constructing an HTTP connector must never raise, even with no API key and
    # no network. Offline mode is forced so no socket is ever opened.
    c = cls(offline=True)
    assert isinstance(c, Connector)
    assert isinstance(c.name, str) and c.name
    assert c.kind in ("aggregator", "bridge", "cex")


@pytest.mark.parametrize("cls", [ZeroEx, OneInch, LiFi, Socket])
def test_http_connector_noop_offline_quote(cls):
    # Offline, a live HTTP connector yields no quote rather than raising — the
    # registry simply skips it. quote() returns None; supports() is False.
    c = cls(offline=True)
    assert c.supports(intent()) is False
    assert c.quote(intent()) is None


@pytest.mark.parametrize("cls", [ZeroEx, OneInch, LiFi, Socket])
def test_http_connector_has_real_endpoint_shape(cls):
    # The skeletons carry their real endpoint host so they are wired correctly
    # the moment a network/key is present.
    c = cls(offline=True)
    assert c.endpoint().startswith("https://")


def test_http_connectors_have_expected_kinds():
    # 0x and 1inch are same-chain aggregators; LiFi and Socket are bridges.
    assert ZeroEx(offline=True).kind == "aggregator"
    assert OneInch(offline=True).kind == "aggregator"
    assert LiFi(offline=True).kind == "bridge"
    assert Socket(offline=True).kind == "bridge"


def test_offline_http_connector_in_registry_is_skipped():
    # An offline HTTP connector contributes no quote; a mock still wins cleanly.
    reg = ConnectorRegistry()
    reg.register(ZeroEx(offline=True))
    reg.register(MockAggregator(name="mock", out=50.0, fee=0.0))
    best = reg.best_quote(intent())
    assert best is not None
    assert best["connector"] == "mock"


# --- default registry -----------------------------------------------------

def test_make_default_registry_is_usable_offline():
    # The default registry must be import-safe and produce a quote offline,
    # because it includes a deterministic mock alongside the (offline) HTTP set.
    reg = make_default_registry(offline=True)
    assert isinstance(reg, ConnectorRegistry)
    assert len(reg.list()) >= 1
    best = reg.best_quote(intent())
    assert best is not None
    assert best["out"] > 0


def test_make_default_registry_routes_cross_chain_to_a_bridge():
    # Offline, the only connectors that can serve a cross-chain intent are the
    # mock bridge(s); HTTP ones no-op. The chosen connector must be a bridge.
    reg = make_default_registry(offline=True)
    chosen, q = reg.route(cross_chain_intent())
    assert chosen is not None
    assert chosen.kind == "bridge"
    assert q["kind"] == "bridge"
