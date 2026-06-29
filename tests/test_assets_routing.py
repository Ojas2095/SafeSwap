"""Assets registry + routing — written before the implementation (TDD).

SafeSwap must price and route a large asset universe, not just the five tokens
in DEFAULT_PRICES. The registry tags each token stable|major|other with a USD
price; routing picks a path for any-token -> any-token, preferring a stable
bridge (USDC) for exotic pairs, and refusing to route through an off-peg stable.
"""
import pytest

from safeswap import SwapIntent
from safeswap import assets
from safeswap.quote import quote, DEFAULT_PRICES
from safeswap.routing import route_for, Route, RouteError, BRIDGE


def intent(**kw):
    d = dict(
        from_chain="Ethereum", from_token="ETH", amount=1.0,
        to_chain="Base", to_token="USDC", max_slippage_bps=50,
    )
    d.update(kw)
    return SwapIntent(**d)


# --- registry: back-compat with DEFAULT_PRICES ----------------------------

def test_default_prices_unchanged_for_legacy_tokens():
    # The five legacy tokens must keep their exact prices so every current test
    # stays green. The registry may add more, but must not move these.
    assert DEFAULT_PRICES["ETH"] == 3400.0
    assert DEFAULT_PRICES["WBTC"] == 96000.0
    assert DEFAULT_PRICES["USDC"] == 1.0
    assert DEFAULT_PRICES["USDT"] == 1.0
    assert DEFAULT_PRICES["DAI"] == 1.0


def test_default_prices_sourced_from_registry():
    # DEFAULT_PRICES is derived from the registry, not a disconnected literal.
    for tok, px in DEFAULT_PRICES.items():
        assert assets.price(tok) == px


# --- registry: the wider universe -----------------------------------------

def test_large_stable_universe_is_tagged_stable_at_peg():
    for s in ("USDT", "USDC", "DAI", "USDP", "TUSD", "FRAX", "PYUSD"):
        assert assets.is_stable(s) is True, s
        assert assets.price(s) == pytest.approx(1.0)


def test_majors_priced_and_not_stable():
    assert assets.is_stable("ETH") is False
    assert assets.is_stable("WBTC") is False
    assert assets.is_stable("BTC") is False
    assert assets.price("ETH") == 3400.0
    assert assets.price("BTC") > 0
    assert assets.price("WBTC") == pytest.approx(assets.price("BTC"))


def test_is_stable_false_for_unknown_and_majors():
    assert assets.is_stable("DOGE") is False
    assert assets.is_stable("ETH") is False


def test_price_unknown_raises():
    with pytest.raises(KeyError):
        assets.price("NOTATOKEN")


def test_all_assets_covers_the_universe():
    universe = assets.all_assets()
    symbols = {a.symbol for a in universe}
    for s in ("USDT", "USDC", "DAI", "USDP", "TUSD", "FRAX", "PYUSD",
              "ETH", "WBTC", "BTC"):
        assert s in symbols
    # each carries a kind and a usd price
    for a in universe:
        assert a.kind in ("stable", "major", "other")
        assert a.usd > 0


def test_register_arbitrary_token():
    assets.register("PEPE", "other", 0.0000012)
    assert "PEPE" in {a.symbol for a in assets.all_assets()}
    assert assets.price("PEPE") == pytest.approx(0.0000012)
    assert assets.is_stable("PEPE") is False
    # a freshly registered stable is recognized as stable
    assets.register("GUSD", "stable", 1.0)
    assert assets.is_stable("GUSD") is True


# --- quotes across the universe (any token vs USDT/USDC/ETH/BTC/WBTC) -------

def test_quote_any_token_against_each_anchor():
    # Quote ETH against each of the named anchors using registry prices.
    anchors = ("USDT", "USDC", "ETH", "BTC", "WBTC")
    for a in anchors:
        prices = {"ETH": assets.price("ETH"), a: assets.price(a)}
        q = quote(intent(from_token="ETH", to_token=a, amount=1.0), prices, fee_bps=0)
        assert q.rate == pytest.approx(assets.price("ETH") / assets.price(a))
        assert q.amount_out == pytest.approx(assets.price("ETH") / assets.price(a))


def test_quote_stable_to_stable_is_par():
    prices = {"USDT": assets.price("USDT"), "USDC": assets.price("USDC")}
    q = quote(intent(from_token="USDT", to_token="USDC", amount=100.0), prices, fee_bps=0)
    assert q.amount_out == pytest.approx(100.0)
    assert q.rate == pytest.approx(1.0)


def test_quote_btc_to_wbtc_is_par():
    prices = {"BTC": assets.price("BTC"), "WBTC": assets.price("WBTC")}
    q = quote(intent(from_token="BTC", to_token="WBTC", amount=2.0), prices, fee_bps=0)
    assert q.amount_out == pytest.approx(2.0)


# --- routing: direct vs bridged --------------------------------------------

def test_route_direct_when_a_leg_is_liquid():
    # ETH -> USDC: USDC is a stable anchor, so route directly (no bridge hop).
    r = route_for(intent(from_token="ETH", to_token="USDC"))
    assert isinstance(r, Route)
    assert r.bridge is None
    assert r.path == ["ETH", "USDC"]
    assert r.ok is True


def test_route_same_token_is_trivial():
    r = route_for(intent(from_token="USDC", to_token="USDC"))
    assert r.path == ["USDC"]
    assert r.bridge is None


def test_route_stable_to_major_is_direct():
    r = route_for(intent(from_token="USDT", to_token="ETH"))
    assert r.bridge is None
    assert r.path == ["USDT", "ETH"]


def test_exotic_to_exotic_routes_via_stable_bridge():
    # Two "other" tokens with no direct liquid pair -> bridge through USDC.
    assets.register("AAA", "other", 5.0)
    assets.register("BBB", "other", 7.0)
    r = route_for(intent(from_token="AAA", to_token="BBB"))
    assert r.bridge == BRIDGE == "USDC"
    assert r.path == ["AAA", "USDC", "BBB"]
    assert r.ok is True


def test_exotic_to_major_does_not_need_bridge():
    # An exotic against a major/stable anchor is directly routable.
    assets.register("CCC", "other", 3.0)
    r = route_for(intent(from_token="CCC", to_token="ETH"))
    assert r.bridge is None
    assert r.path == ["CCC", "ETH"]


# --- routing: peg awareness -------------------------------------------------

def test_refuse_to_bridge_when_no_stable_on_peg():
    # If every candidate bridge stable is off peg, routing must refuse rather
    # than silently send funds through a depegged hop.
    assets.register("DDD", "other", 4.0)
    assets.register("EEE", "other", 9.0)
    depegged = {s: 0.90 for s in ("USDC", "USDT", "DAI", "USDP", "TUSD", "FRAX", "PYUSD")}
    with pytest.raises(RouteError):
        route_for(intent(from_token="DDD", to_token="EEE"), peg_prices=depegged)


def test_off_peg_bridge_falls_back_to_healthy_stable():
    # If a backup healthy stable exists, route through it instead of failing.
    assets.register("FFF", "other", 2.0)
    assets.register("GGG", "other", 6.0)
    # USDC depegged, USDT healthy -> route via USDT.
    r = route_for(intent(from_token="FFF", to_token="GGG"),
                  peg_prices={"USDC": 0.90, "USDT": 1.0})
    assert r.bridge == "USDT"
    assert r.path == ["FFF", "USDT", "GGG"]
    assert r.ok is True


def test_direct_off_peg_leg_is_refused():
    # If a leg itself is an off-peg stable, the route is unsafe.
    with pytest.raises(RouteError):
        route_for(intent(from_token="ETH", to_token="USDC"),
                  peg_prices={"USDC": 0.85})


def test_on_peg_bridge_within_tolerance_is_fine():
    assets.register("HHH", "other", 1.5)
    assets.register("III", "other", 8.0)
    # USDC 0.3% off — within default 0.5% tolerance -> still usable.
    r = route_for(intent(from_token="HHH", to_token="III"),
                  peg_prices={"USDC": 0.997})
    assert r.bridge == "USDC"
    assert r.ok is True
