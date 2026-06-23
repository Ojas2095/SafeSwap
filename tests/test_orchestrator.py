"""Safety orchestrator contract — written before the implementation (TDD)."""
import pytest
from safeswap import SafeSwap, SwapIntent


def intent(**kw):
    d = dict(
        from_chain="Ethereum", from_token="ETH", amount=1.0,
        to_chain="Base", to_token="USDC", max_slippage_bps=50,
    )
    d.update(kw)
    return SwapIntent(**d)


def test_normal_swap_is_safe_and_runs_all_gates():
    plan = SafeSwap().plan(intent(amount=2.0))
    assert plan.safe is True
    assert plan.verdict == "SAFE"
    assert [g.name for g in plan.gates] == ["simulate", "depeg", "slippage", "private-route", "atomic-settle"]
    assert all(g.passed for g in plan.gates)


def test_quote_math_eth_to_usdc():
    # 2 ETH * $3400 = $6800, minus 0.1% fee, / $1 (USDC)
    plan = SafeSwap().plan(intent(amount=2.0))
    assert plan.quote.amount_out == pytest.approx(6800 * 0.999, rel=1e-9)
    assert plan.quote.fee_usd == pytest.approx(6.8, rel=1e-9)


def test_quote_math_token_to_token():
    plan = SafeSwap().plan(intent(from_token="ETH", to_token="WBTC", amount=10.0))
    assert plan.quote.amount_out == pytest.approx(34000 * 0.999 / 96000, rel=1e-9)


def test_depeg_blocks_and_short_circuits_nothing_moves():
    # USDC reported at 0.97 — off peg
    ss = SafeSwap(prices={"ETH": 3400, "USDC": 0.97, "USDT": 1.0, "DAI": 1.0, "WBTC": 96000})
    plan = ss.plan(intent())
    assert plan.safe is False
    assert plan.verdict == "BLOCKED"
    # ran simulate + depeg, then stopped — slippage/private/atomic never ran
    assert [g.name for g in plan.gates] == ["simulate", "depeg"]
    assert plan.gates[-1].name == "depeg" and plan.gates[-1].passed is False
    assert "peg" in plan.gates[-1].detail.lower()


def test_non_stable_legs_skip_depeg_concern_but_gate_still_passes():
    # ETH -> WBTC: no stable leg; depeg gate should pass trivially
    plan = SafeSwap().plan(intent(from_token="ETH", to_token="WBTC"))
    depeg = next(g for g in plan.gates if g.name == "depeg")
    assert depeg.passed is True


def test_slippage_beyond_cap_blocks():
    # realizable price is 120 bps worse than quote; cap is 50 bps
    ss = SafeSwap(realized_slippage_bps=120)
    plan = ss.plan(intent(max_slippage_bps=50))
    assert plan.safe is False
    blocked = [g for g in plan.gates if not g.passed]
    assert blocked and blocked[0].name == "slippage"


def test_slippage_within_cap_passes():
    ss = SafeSwap(realized_slippage_bps=30)
    plan = ss.plan(intent(max_slippage_bps=50))
    assert all(g.passed for g in plan.gates)


def test_atomic_gate_blocks_unsupported_chain():
    plan = SafeSwap().plan(intent(to_chain="Dogecoin"))
    atomic = [g for g in plan.gates if g.name == "atomic-settle"]
    # either atomic ran and failed, or an earlier gate already failed — but it must not be SAFE
    assert plan.safe is False


def test_plan_is_json_serializable():
    plan = SafeSwap().plan(intent())
    d = plan.to_dict()
    import json
    json.dumps(d)  # must not raise
    assert d["verdict"] == "SAFE"
    assert len(d["gates"]) == 5
    assert "amount_out" in d["quote"]
