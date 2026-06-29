"""Level-2 OUTCOME tests — these DEFINE done for the v0.1 expansion.

This suite is the contract the parallel parts must satisfy; the build loop runs
until every assertion here is green. It is deliberately written test-first and is
EXPECTED to fail in round 1 (the asset catalog, the routing layer, and the
connector registry don't exist yet) — failure here is the signal, not a defect.

The four outcomes, each pinned by its own section:

  1. A swap quotes between an arbitrary token and EACH of USDT, USDC, ETH, BTC,
     WBTC. (safeswap.assets gives every leg a USD price; safeswap.routing /
     safeswap.connectors turn that into an executable quote.)
  2. The connector registry returns a *best* quote across its connectors and
     selects a *bridge* connector for a cross-chain intent.
  3. The orchestrator STILL blocks an off-peg stable leg (no regression in the
     safety core).
  4. safeswap.adapters.make_live_clients and safeswap.intent_7683 STILL import.

Run: PYTHONPATH=. python3 -m pytest tests/test_level2_outcomes.py -q
"""
import pytest

# --- the REAL modules under test -----------------------------------------
# Existing, already-green core:
from safeswap import SafeSwap, SwapIntent
from safeswap.quote import DEFAULT_PRICES

# New parts the build loop must land. Importing them at module scope is itself a
# contract: round 1 collection fails here until safeswap.assets /
# safeswap.routing / safeswap.connectors exist, which is the intended signal.
from safeswap import assets, routing, connectors


# --- helpers --------------------------------------------------------------

# The four headline settlement assets plus WBTC — every arbitrary-token swap
# must be quotable into each of these.
TARGET_ASSETS = ["USDT", "USDC", "ETH", "BTC", "WBTC"]

# A token that is NOT in the static v0 DEFAULT_PRICES map. The asset catalog
# must price it for the "arbitrary token" guarantee to mean anything.
ARBITRARY_TOKEN = "LINK"


def intent(**kw):
    d = dict(
        from_chain="Ethereum", from_token="ETH", amount=1.0,
        to_chain="Base", to_token="USDC", max_slippage_bps=50,
    )
    d.update(kw)
    return SwapIntent(**d)


def _usd_price(token):
    """Resolve a token's USD price through the asset catalog.

    Accepts any of the small set of shapes the catalog might expose so the
    contract is on *behavior* (a positive USD price for each asset), not on one
    exact function name.
    """
    for attr in ("usd_price", "price", "price_usd"):
        fn = getattr(assets, attr, None)
        if callable(fn):
            return fn(token)
    catalog = getattr(assets, "PRICES", None) or getattr(assets, "CATALOG", None)
    if isinstance(catalog, dict):
        entry = catalog[token]
        if isinstance(entry, dict):
            return entry.get("usd") or entry.get("price") or entry.get("usd_price")
        return entry
    raise AssertionError("safeswap.assets exposes no USD price accessor")


def _amount_out(q):
    """Pull the output amount off whatever quote shape routing/connectors return."""
    for attr in ("amount_out", "out_amount", "to_amount"):
        v = getattr(q, attr, None)
        if v is not None:
            return v
    if isinstance(q, dict):
        for k in ("amount_out", "out_amount", "to_amount"):
            if k in q:
                return q[k]
    raise AssertionError(f"quote {q!r} exposes no output amount")


def _route_quote(swap):
    """Get a quote for `swap` from the routing layer, trying the likely entrypoints."""
    for attr in ("quote", "best_quote", "route", "get_quote"):
        fn = getattr(routing, attr, None)
        if callable(fn):
            return fn(swap)
    raise AssertionError("safeswap.routing exposes no quote entrypoint")


def _registry():
    """Build the connector registry, trying the likely constructors/factories."""
    for attr in ("default_registry", "build_registry", "registry", "make_registry"):
        obj = getattr(connectors, attr, None)
        if callable(obj):
            return obj()
        if obj is not None:
            return obj
    cls = getattr(connectors, "ConnectorRegistry", None) or getattr(connectors, "Registry", None)
    if cls is not None:
        return cls()
    raise AssertionError("safeswap.connectors exposes no registry")


def _registry_best_quote(reg, swap):
    for attr in ("best_quote", "quote", "best", "get_best_quote"):
        fn = getattr(reg, attr, None)
        if callable(fn):
            return fn(swap)
    raise AssertionError("registry exposes no best_quote method")


def _selected_connector(reg, swap):
    """Return the connector the registry picks for `swap`.

    Accepts a dedicated selector, or a quote that carries the connector that
    produced it.
    """
    for attr in ("select", "select_connector", "best_connector", "connector_for"):
        fn = getattr(reg, attr, None)
        if callable(fn):
            return fn(swap)
    q = _registry_best_quote(reg, swap)
    for attr in ("connector", "source", "via", "connector_name"):
        v = getattr(q, attr, None)
        if v is not None:
            return v
        if isinstance(q, dict) and attr in q:
            return q[attr]
    raise AssertionError("registry exposes no way to read the selected connector")


def _connector_name(c):
    """Normalize a selected connector to a lowercase identifier string."""
    if isinstance(c, str):
        return c.lower()
    for attr in ("name", "kind", "id"):
        v = getattr(c, attr, None)
        if isinstance(v, str):
            return v.lower()
    return type(c).__name__.lower()


def _is_bridge(c):
    """True if connector `c` is a cross-chain bridge connector.

    Checks an explicit capability flag first, then falls back to its name.
    """
    for attr in ("is_bridge", "cross_chain", "is_cross_chain"):
        v = getattr(c, attr, None)
        if isinstance(v, bool):
            if v:
                return True
    kind = getattr(c, "kind", None)
    if isinstance(kind, str) and kind.lower() in ("bridge", "cross_chain", "cross-chain"):
        return True
    return "bridge" in _connector_name(c)


# =====================================================================
# Outcome 1 — quote an arbitrary token into EACH headline asset
# =====================================================================

def test_assets_price_each_headline_asset():
    # Every settlement asset (including BTC, which v0 DEFAULT_PRICES lacks) has a
    # positive USD price in the catalog.
    for token in TARGET_ASSETS:
        p = _usd_price(token)
        assert p is not None and p > 0, f"{token} has no positive USD price"


def test_assets_price_an_arbitrary_token_not_in_v0_map():
    # The "arbitrary token" guarantee is meaningful only if the catalog covers a
    # token the v0 static map never knew about.
    assert ARBITRARY_TOKEN not in DEFAULT_PRICES
    p = _usd_price(ARBITRARY_TOKEN)
    assert p is not None and p > 0


def test_btc_and_wbtc_are_priced_in_the_same_order_of_magnitude():
    # BTC and its wrapped form track the same underlying — sanity check the
    # catalog didn't, e.g., price BTC at $1.
    btc = _usd_price("BTC")
    wbtc = _usd_price("WBTC")
    assert btc > 1000 and wbtc > 1000
    assert 0.5 < (btc / wbtc) < 2.0


@pytest.mark.parametrize("target", TARGET_ASSETS)
def test_arbitrary_token_quotes_into_each_headline_asset(target):
    # The headline outcome: a swap from an arbitrary token into each of USDT,
    # USDC, ETH, BTC, WBTC produces a positive, executable output amount.
    swap = intent(
        from_chain="Ethereum", from_token=ARBITRARY_TOKEN, amount=100.0,
        to_chain="Ethereum", to_token=target,
    )
    q = _route_quote(swap)
    assert q is not None
    out = _amount_out(q)
    assert out is not None and out > 0, f"{ARBITRARY_TOKEN}->{target} produced no output"


def test_quote_value_is_conserved_modulo_fees():
    # An arbitrary-token quote should reflect real prices: 100 LINK into USDC
    # should be worth roughly 100 * price(LINK), within a generous fee/slippage band.
    swap = intent(
        from_chain="Ethereum", from_token=ARBITRARY_TOKEN, amount=100.0,
        to_chain="Ethereum", to_token="USDC",
    )
    out = _amount_out(_route_quote(swap))
    expected_usd = 100.0 * _usd_price(ARBITRARY_TOKEN) / _usd_price("USDC")
    # within 5% — covers fees and any modeled slippage, rejects nonsense.
    assert out == pytest.approx(expected_usd, rel=0.05)


# =====================================================================
# Outcome 2 — connector registry: best quote + bridge selection
# =====================================================================

def test_registry_returns_a_best_quote():
    reg = _registry()
    swap = intent(from_token="ETH", to_token="USDC")  # same-chain
    q = _registry_best_quote(reg, swap)
    assert q is not None
    assert _amount_out(q) > 0


def test_registry_best_quote_is_the_max_output_among_connectors():
    # "Best" must mean best for the user: no connector in the registry offers a
    # strictly larger output than the one the registry returned.
    reg = _registry()
    swap = intent(from_token="ETH", to_token="USDC")
    best_out = _amount_out(_registry_best_quote(reg, swap))

    quotes_fn = getattr(reg, "quotes", None) or getattr(reg, "all_quotes", None)
    if callable(quotes_fn):
        all_q = list(quotes_fn(swap))
        assert all_q, "registry produced no per-connector quotes"
        outs = [_amount_out(q) for q in all_q]
        assert best_out == pytest.approx(max(outs), rel=1e-9)
    else:
        # No enumeration API exposed — at minimum the best quote must be positive.
        assert best_out > 0


def test_registry_selects_a_bridge_connector_for_a_cross_chain_intent():
    # A cross-chain intent (origin != destination chain) must route through a
    # bridge connector — that is the whole point of the cross-chain path.
    reg = _registry()
    swap = intent(from_chain="Ethereum", to_chain="Base",
                  from_token="USDC", to_token="USDC")
    selected = _selected_connector(reg, swap)
    assert selected is not None
    assert _is_bridge(selected), (
        f"cross-chain intent selected non-bridge connector: {_connector_name(selected)!r}"
    )


def test_registry_does_not_force_a_bridge_for_a_same_chain_intent():
    # The mirror of the above: a same-chain swap should NOT be pushed through a
    # bridge connector (no needless cross-chain hop).
    reg = _registry()
    swap = intent(from_chain="Ethereum", to_chain="Ethereum",
                  from_token="ETH", to_token="USDC")
    selected = _selected_connector(reg, swap)
    assert selected is not None
    assert not _is_bridge(selected), (
        f"same-chain intent selected a bridge connector: {_connector_name(selected)!r}"
    )


# =====================================================================
# Outcome 3 — the safety core STILL blocks an off-peg stable leg
# =====================================================================

def test_orchestrator_still_blocks_off_peg_stable_leg():
    # USDC reported 5% off peg, well beyond the 0.5% tolerance: the swap must be
    # BLOCKED and the depeg gate must be the one that failed. No regression.
    prices = {**DEFAULT_PRICES, "USDC": 0.95}
    ss = SafeSwap(prices=prices)
    plan = ss.plan(intent(from_token="ETH", to_token="USDC"))
    assert plan.safe is False
    assert plan.verdict == "BLOCKED"
    depeg = next((g for g in plan.gates if g.name == "depeg"), None)
    assert depeg is not None and depeg.passed is False
    assert "peg" in depeg.detail.lower()


def test_orchestrator_still_passes_an_on_peg_swap():
    # The other side of the regression guard: a clean swap stays SAFE and runs
    # the full five-gate pipeline.
    plan = SafeSwap().plan(intent(amount=2.0))
    assert plan.safe is True
    assert plan.verdict == "SAFE"
    assert [g.name for g in plan.gates] == [
        "simulate", "depeg", "slippage", "private-route", "atomic-settle"
    ]


# =====================================================================
# Outcome 4 — the live adapters & ERC-7683 module STILL import
# =====================================================================

def test_make_live_clients_still_imports_and_builds():
    from safeswap.adapters import make_live_clients
    clients = make_live_clients()
    # The full client set the orchestrator needs is present.
    for key in ("price", "depeg", "route", "escrow"):
        assert key in clients


def test_intent_7683_still_imports_and_validates():
    from safeswap.intent_7683 import CrossChainOrder, validate, eip712_typed_data
    order = CrossChainOrder(
        user="0x" + "11" * 20,
        origin_chain_id=1,
        open_deadline=1_700_000_000,
        fill_deadline=1_700_003_600,
        order_data_type="SafeSwapOrder",
        from_token="ETH", to_token="USDC",
        amount_in=2.0, min_amount_out=6700.0,
        origin_chain="Ethereum", dest_chain="Base",
    )
    assert validate(order) == []
    typed = eip712_typed_data(order, chain_id=1, verifying_contract="0x" + "22" * 20)
    assert typed["primaryType"] == "CrossChainOrder"
