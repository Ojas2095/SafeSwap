"""End-to-end use-case coverage — pure tests, no source edits.

Exercises the real public APIs (quote math, the safety gates via the
orchestrator, intent_7683 validation, the solver loop, and the live-data
adapter factory) from basics through edge cases. These complement the
unit-level suites: they assert the *behaviors a user relies on* rather than
re-test internals.

Run: PYTHONPATH=. python3 -m pytest tests/test_usecases.py -q
"""
import json

import pytest

from safeswap import SafeSwap, SwapIntent
from safeswap.quote import quote, DEFAULT_PRICES
from safeswap.gates import STABLES
from safeswap.intent_7683 import CrossChainOrder, validate
from safeswap.solver import Solver
from safeswap.adapters import make_live_clients
from safeswap.clients import (
    PriceFeed,
    DepegFeed,
    RouteProvider,
    EscrowStatus,
)


# --- helpers --------------------------------------------------------------

def intent(**kw):
    d = dict(
        from_chain="Ethereum", from_token="ETH", amount=1.0,
        to_chain="Base", to_token="USDC", max_slippage_bps=50,
    )
    d.update(kw)
    return SwapIntent(**d)


def order(**kw):
    d = dict(
        user="0x" + "11" * 20,
        origin_chain_id=1,
        open_deadline=1_700_000_000,
        fill_deadline=1_700_003_600,
        order_data_type="SafeSwapOrder",
        from_token="ETH",
        to_token="USDC",
        amount_in=2.0,
        min_amount_out=6700.0,
        origin_chain="Ethereum",
        dest_chain="Base",
    )
    d.update(kw)
    return CrossChainOrder(**d)


def gate(plan, name):
    """Return the GateResult with `name`, or None if it never ran (short-circuit)."""
    for g in plan.gates:
        if g.name == name:
            return g
    return None


# =====================================================================
# 1. Quote math across token pairs and amounts
# =====================================================================

@pytest.mark.parametrize(
    "from_token, to_token, amount, expected_out",
    [
        # 0.1% fee (10 bps default) spans both legs: out = in_usd*0.999 / price_to
        ("ETH", "USDC", 1.0, 3400.0 * 0.999),          # 3396.6
        ("ETH", "USDC", 2.5, 2.5 * 3400.0 * 0.999),    # 8491.5
        ("WBTC", "USDC", 1.0, 96000.0 * 0.999),        # 95904.0
        ("WBTC", "DAI", 0.5, 0.5 * 96000.0 * 0.999),   # 47952.0
        ("USDC", "USDT", 1000.0, 1000.0 * 0.999),      # 999.0
        ("USDC", "DAI", 250.0, 250.0 * 0.999),         # 249.75
        ("ETH", "WBTC", 10.0, 10.0 * 3400.0 * 0.999 / 96000.0),
        ("DAI", "ETH", 6800.0, 6800.0 * 0.999 / 3400.0),
    ],
)
def test_quote_amount_out_across_pairs_and_amounts(from_token, to_token, amount, expected_out):
    q = quote(intent(from_token=from_token, to_token=to_token, amount=amount),
              DEFAULT_PRICES, fee_bps=10)
    assert q.amount_out == pytest.approx(expected_out, rel=1e-9)
    assert q.from_token == from_token and q.to_token == to_token
    assert q.amount_in == amount


def test_quote_rate_is_price_ratio():
    q = quote(intent(from_token="ETH", to_token="USDC"), DEFAULT_PRICES, fee_bps=10)
    assert q.rate == pytest.approx(DEFAULT_PRICES["ETH"] / DEFAULT_PRICES["USDC"])
    q2 = quote(intent(from_token="ETH", to_token="WBTC"), DEFAULT_PRICES, fee_bps=10)
    assert q2.rate == pytest.approx(DEFAULT_PRICES["ETH"] / DEFAULT_PRICES["WBTC"])


def test_quote_fee_scales_with_notional_and_bps():
    # in_usd for 2 ETH = 6800; fee at 10 bps = 6.8, at 30 bps = 20.4
    q10 = quote(intent(from_token="ETH", to_token="USDC", amount=2.0), DEFAULT_PRICES, fee_bps=10)
    q30 = quote(intent(from_token="ETH", to_token="USDC", amount=2.0), DEFAULT_PRICES, fee_bps=30)
    assert q10.in_usd == pytest.approx(6800.0)
    assert q10.fee_usd == pytest.approx(6.8)
    assert q30.fee_usd == pytest.approx(20.4)
    # higher fee => strictly less out
    assert q30.amount_out < q10.amount_out


def test_quote_zero_fee_is_pure_value_conversion():
    q = quote(intent(from_token="ETH", to_token="USDC", amount=3.0), DEFAULT_PRICES, fee_bps=0)
    assert q.fee_usd == 0.0
    assert q.amount_out == pytest.approx(3.0 * 3400.0)  # no fee taken


def test_quote_roundtrip_pair_loses_only_the_fee():
    # ETH -> USDC -> ETH at zero fee returns the original notional exactly.
    a = quote(intent(from_token="ETH", to_token="USDC", amount=1.0), DEFAULT_PRICES, fee_bps=0)
    b = quote(intent(from_token="USDC", to_token="ETH", amount=a.amount_out), DEFAULT_PRICES, fee_bps=0)
    assert b.amount_out == pytest.approx(1.0, rel=1e-9)


# =====================================================================
# 2. Slippage gate: exactly AT cap passes, 1 bps over fails
# =====================================================================

def test_slippage_exactly_at_cap_passes():
    # realized == cap is within tolerance (gate fails only when realized > cap).
    ss = SafeSwap(realized_slippage_bps=50)
    plan = ss.plan(intent(max_slippage_bps=50))
    g = gate(plan, "slippage")
    assert g is not None and g.passed is True
    assert plan.safe is True


def test_slippage_one_bps_over_cap_fails():
    ss = SafeSwap(realized_slippage_bps=51)
    plan = ss.plan(intent(max_slippage_bps=50))
    g = gate(plan, "slippage")
    assert g is not None and g.passed is False
    assert plan.safe is False
    assert plan.verdict == "BLOCKED"


def test_slippage_well_under_cap_passes():
    ss = SafeSwap(realized_slippage_bps=5)
    plan = ss.plan(intent(max_slippage_bps=50))
    assert gate(plan, "slippage").passed is True


def test_slippage_block_short_circuits_before_atomic_gate():
    # On the first failure the pipeline stops, so later gates never run.
    ss = SafeSwap(realized_slippage_bps=999)
    plan = ss.plan(intent(max_slippage_bps=10))
    assert gate(plan, "slippage").passed is False
    assert gate(plan, "private-route") is None
    assert gate(plan, "atomic-settle") is None


# =====================================================================
# 3. Depeg gate: FROM stable leg vs TO stable leg
# =====================================================================

def _depegged(token, price):
    prices = dict(DEFAULT_PRICES)
    prices[token] = price
    return SafeSwap(prices=prices)


def test_depeg_on_from_stable_leg_blocks():
    # USDC (the FROM leg) at 0.95 == 5% off peg, over the 0.5% tolerance.
    ss = _depegged("USDC", 0.95)
    plan = ss.plan(intent(from_token="USDC", from_chain="Base", to_token="ETH", to_chain="Ethereum"))
    g = gate(plan, "depeg")
    assert g.passed is False
    assert "USDC" in g.detail
    assert plan.safe is False


def test_depeg_on_to_stable_leg_blocks():
    # DAI (the TO leg) at 1.07 == 7% off peg.
    ss = _depegged("DAI", 1.07)
    plan = ss.plan(intent(from_token="ETH", to_token="DAI"))
    g = gate(plan, "depeg")
    assert g.passed is False
    assert "DAI" in g.detail
    assert plan.safe is False


def test_depeg_exactly_at_tolerance_passes():
    # deviation == peg_tol passes (gate fails only when dev > tol, strict).
    ss = SafeSwap(prices={**DEFAULT_PRICES, "USDC": 1.005}, peg_tol=0.005)
    plan = ss.plan(intent(from_token="ETH", to_token="USDC"))
    assert gate(plan, "depeg").passed is True


def test_depeg_just_over_tolerance_fails():
    ss = SafeSwap(prices={**DEFAULT_PRICES, "USDC": 1.0051}, peg_tol=0.005)
    plan = ss.plan(intent(from_token="ETH", to_token="USDC"))
    assert gate(plan, "depeg").passed is False


def test_depeg_both_stable_legs_on_peg_passes():
    # Stable -> stable, both on peg: gate runs and passes (peg risk applies, clears).
    ss = SafeSwap()
    plan = ss.plan(intent(from_token="USDC", to_token="DAI"))
    g = gate(plan, "depeg")
    assert g.passed is True
    assert "on peg" in g.detail.lower()


# =====================================================================
# 4. Non-stable pair skips depeg (peg risk doesn't apply)
# =====================================================================

def test_non_stable_pair_skips_depeg():
    # ETH -> WBTC: no stablecoin legs, so the depeg gate is a no-op pass.
    ss = SafeSwap()
    plan = ss.plan(intent(from_token="ETH", to_chain="Ethereum", to_token="WBTC"))
    g = gate(plan, "depeg")
    assert g.passed is True
    assert "no stablecoin" in g.detail.lower()
    assert "ETH" not in STABLES and "WBTC" not in STABLES


def test_non_stable_pair_unaffected_by_a_depegged_stable():
    # Even with USDC wildly off peg, an ETH->WBTC swap has no stable leg, so the
    # depeg gate ignores it and the swap stays SAFE.
    ss = _depegged("USDC", 0.50)
    plan = ss.plan(intent(from_token="ETH", to_chain="Ethereum", to_token="WBTC"))
    assert gate(plan, "depeg").passed is True
    assert plan.safe is True


# =====================================================================
# 5. Atomic gate blocks an unsupported chain
# =====================================================================

def test_atomic_gate_blocks_unsupported_to_chain():
    ss = SafeSwap()
    plan = ss.plan(intent(to_chain="Dogecoin"))  # no escrow there
    g = gate(plan, "atomic-settle")
    assert g.passed is False
    assert "Dogecoin" in g.detail
    assert plan.safe is False
    assert plan.verdict == "BLOCKED"


def test_atomic_gate_blocks_unsupported_from_chain():
    ss = SafeSwap()
    plan = ss.plan(intent(from_chain="Fakechain"))
    g = gate(plan, "atomic-settle")
    assert g.passed is False
    assert "Fakechain" in g.detail


def test_atomic_gate_passes_for_supported_chains():
    ss = SafeSwap()
    plan = ss.plan(intent(from_chain="Ethereum", to_chain="Arbitrum"))
    assert gate(plan, "atomic-settle").passed is True
    assert plan.safe is True


def test_atomic_gate_lists_every_missing_chain():
    # Both legs on unsupported chains -> both named in the detail.
    ss = SafeSwap()
    plan = ss.plan(intent(from_chain="Fakechain", to_chain="Dogecoin"))
    g = gate(plan, "atomic-settle")
    assert g.passed is False
    assert "Fakechain" in g.detail and "Dogecoin" in g.detail


# =====================================================================
# 6. intent_7683.validate edge cases
# =====================================================================

def test_validate_good_order_has_no_errors():
    assert validate(order()) == []


def test_validate_equal_deadlines_rejected():
    # open_deadline >= fill_deadline is invalid; equality is the boundary.
    errs = validate(order(open_deadline=1_700_000_000, fill_deadline=1_700_000_000))
    assert any("deadline" in e.lower() for e in errs)


def test_validate_one_second_apart_is_valid():
    # The smallest strictly-increasing gap is accepted.
    assert validate(order(open_deadline=1_700_000_000, fill_deadline=1_700_000_001)) == []


def test_validate_zero_amount_in_rejected():
    errs = validate(order(amount_in=0.0))
    assert any("amount_in" in e.lower() for e in errs)


def test_validate_zero_min_amount_out_rejected():
    errs = validate(order(min_amount_out=0.0))
    assert any("min_amount_out" in e.lower() or "min amount out" in e.lower() for e in errs)


def test_validate_negative_amounts_rejected():
    errs = validate(order(amount_in=-1.0, min_amount_out=-2.0))
    assert len(errs) >= 2


def test_validate_accumulates_multiple_errors():
    # zero amount_in AND inverted deadlines -> at least two independent errors.
    errs = validate(order(amount_in=0.0, open_deadline=10, fill_deadline=5))
    assert len(errs) >= 2
    assert any("amount" in e.lower() for e in errs)
    assert any("deadline" in e.lower() for e in errs)


# =====================================================================
# 7. Solver processes a mixed batch (safe + blocked) with correct statuses
# =====================================================================

def test_solver_mixed_batch_statuses_are_correct():
    solver = Solver()
    safe1 = solver.submit(intent())                                  # ETH->USDC, safe
    safe2 = solver.submit(intent(from_token="WBTC", amount=0.25))    # WBTC->USDC, safe
    bad_chain = solver.submit(intent(to_chain="Dogecoin"))           # no escrow -> blocked
    bad_slip = solver.submit(intent(max_slippage_bps=0))             # 0 cap, but realized 0 == cap -> still safe
    n = solver.process_all()
    assert n == 4

    assert solver.status(safe1)["status"] == "settled"
    assert solver.status(safe2)["status"] == "settled"
    assert solver.status(bad_chain)["status"] == "blocked"
    # realized slippage defaults to 0, cap 0: 0 > 0 is False, so it clears.
    assert solver.status(bad_slip)["status"] == "settled"

    # Blocked order recorded its BLOCKED plan and was never escrowed.
    blocked = solver.status(bad_chain)
    assert blocked["plan"]["verdict"] == "BLOCKED"
    assert blocked["settlement"] is None

    # Settled order carries a successful settlement.
    settled = solver.status(safe1)
    assert settled["plan"]["verdict"] == "SAFE"
    assert settled["settlement"]["settled"] is True


def test_solver_mixed_batch_with_depeg_block():
    # A depegged orchestrator blocks any stable leg; non-stable swaps still settle.
    bad_prices = {**DEFAULT_PRICES, "USDC": 0.90}  # 10% off peg
    solver = Solver(orchestrator=SafeSwap(prices=bad_prices))
    stable_leg = solver.submit(intent(from_token="ETH", to_token="USDC"))   # blocked by depeg
    no_stable = solver.submit(intent(from_token="ETH", to_chain="Ethereum", to_token="WBTC"))  # safe
    solver.process_all()
    assert solver.status(stable_leg)["status"] == "blocked"
    assert solver.status(no_stable)["status"] == "settled"


def test_solver_listing_is_complete_and_json_serializable():
    solver = Solver()
    solver.submit(intent())
    solver.submit(intent(to_chain="Dogecoin"))
    solver.process_all()
    listing = solver.list_statuses()
    assert len(listing) == 2
    statuses = sorted(r["status"] for r in listing)
    assert statuses == ["blocked", "settled"]
    json.dumps(listing)  # must not raise


# =====================================================================
# 8. adapters.make_live_clients() returns protocol-conformant clients
# =====================================================================

def test_make_live_clients_are_protocol_conformant():
    clients = make_live_clients()
    assert isinstance(clients["price"], PriceFeed)
    assert isinstance(clients["depeg"], DepegFeed)
    assert isinstance(clients["route"], RouteProvider)
    assert isinstance(clients["escrow"], EscrowStatus)


def test_make_live_clients_carries_labeled_notes():
    clients = make_live_clients()
    assert set(clients["notes"]) == {"price", "depeg", "route", "escrow"}
    for key, label in clients["notes"].items():
        assert label.startswith("LIVE ") or label.startswith("MOCK "), (key, label)


def test_live_clients_plug_into_safeswap_and_produce_a_safe_plan():
    clients = make_live_clients()
    ss = SafeSwap(clients={k: clients[k] for k in ("price", "depeg", "route", "escrow")})
    plan = ss.plan(intent(amount=2.0))  # ETH -> USDC, supported chains, on peg
    assert plan.quote.amount_out > 0
    assert plan.safe is True
    assert plan.gates[0].name == "simulate"


def test_live_clients_respect_supported_chains_override():
    # The escrow client honors a restricted chain set, so an off-set chain blocks.
    clients = make_live_clients(supported_chains={"Ethereum", "Base"})
    ss = SafeSwap(clients={k: clients[k] for k in ("price", "depeg", "route", "escrow")})
    plan = ss.plan(intent(to_chain="Arbitrum"))  # not in the restricted set
    assert gate(plan, "atomic-settle").passed is False
    assert plan.safe is False
