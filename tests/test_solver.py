"""Solver loop contract — written before the implementation (TDD).

The Solver queues signed intents, runs the SafeSwap orchestrator over each,
settles the SAFE ones via LocalEscrowSolver, and refuses the BLOCKED ones —
funds untouched. Statuses are queryable per-order and in bulk.
"""
import pytest
from safeswap import SafeSwap, SwapIntent
from safeswap.solver import Solver, LocalEscrowSolver, Settlement


def intent(**kw):
    d = dict(
        from_chain="Ethereum", from_token="ETH", amount=1.0,
        to_chain="Base", to_token="USDC", max_slippage_bps=50,
    )
    d.update(kw)
    return SwapIntent(**d)


# A SafeSwap orchestrator that reports USDC off peg — every USDC leg blocks.
def depegged_orchestrator():
    return SafeSwap(prices={"ETH": 3400, "USDC": 0.95, "USDT": 1.0, "DAI": 1.0, "WBTC": 96000})


# ---- LocalEscrowSolver API must remain intact (server.py imports it) --------

def test_local_escrow_solver_api_intact():
    plan = SafeSwap().plan(intent(amount=2.0))
    s = LocalEscrowSolver().settle(plan)
    assert isinstance(s, Settlement)
    assert s.settled is True
    assert "to_dict" in dir(s) and s.to_dict()["settled"] is True


# ---- submit returns an order id, enqueues, starts unsettled -----------------

def test_submit_returns_order_id_and_enqueues():
    solver = Solver()
    oid = solver.submit(intent())
    assert isinstance(oid, str) and oid
    st = solver.status(oid)
    assert st["status"] == "queued"
    assert st["order_id"] == oid


def test_submit_returns_unique_order_ids():
    solver = Solver()
    a = solver.submit(intent())
    b = solver.submit(intent(amount=2.0))
    assert a != b


# ---- process_all settles SAFE intents ---------------------------------------

def test_safe_intent_settles():
    solver = Solver()
    oid = solver.submit(intent())  # ETH -> USDC, on peg, supported chains
    solver.process_all()
    st = solver.status(oid)
    assert st["status"] == "settled"
    assert st["plan"]["verdict"] == "SAFE"
    assert st["settlement"]["settled"] is True


# ---- process_all refuses BLOCKED intents — not settled ----------------------

def test_unsafe_intent_is_blocked_not_settled():
    # Inject a depegged orchestrator: the USDC leg trips the depeg gate.
    solver = Solver(orchestrator=depegged_orchestrator())
    oid = solver.submit(intent())
    solver.process_all()
    st = solver.status(oid)
    assert st["status"] == "blocked"
    assert st["plan"]["verdict"] == "BLOCKED"
    # blocked means funds untouched — no successful settlement recorded
    assert st.get("settlement") is None or st["settlement"]["settled"] is False


def test_blocked_does_not_call_settle(monkeypatch):
    solver = Solver(orchestrator=depegged_orchestrator())
    called = {"n": 0}
    real = solver.escrow.settle

    def spy(plan):
        called["n"] += 1
        return real(plan)

    monkeypatch.setattr(solver.escrow, "settle", spy)
    solver.submit(intent())
    solver.process_all()
    assert called["n"] == 0  # never escrow a blocked plan


# ---- mixed queue: safe settles, unsafe blocks, both queryable ---------------

def test_mixed_queue_statuses_queryable():
    solver = Solver()
    safe_oid = solver.submit(intent())                       # ETH -> USDC, safe
    bad_oid = solver.submit(intent(to_chain="Dogecoin"))     # no escrow there -> blocked
    solver.process_all()

    assert solver.status(safe_oid)["status"] == "settled"
    assert solver.status(bad_oid)["status"] == "blocked"

    listing = solver.list_statuses()
    assert len(listing) == 2
    by_id = {r["order_id"]: r for r in listing}
    assert by_id[safe_oid]["status"] == "settled"
    assert by_id[bad_oid]["status"] == "blocked"


# ---- process_all drains the queue; re-running is a no-op --------------------

def test_process_all_drains_queue_and_is_idempotent():
    solver = Solver()
    oid = solver.submit(intent())
    processed = solver.process_all()
    assert processed == 1
    # nothing left to process
    assert solver.process_all() == 0
    assert solver.status(oid)["status"] == "settled"


# ---- status() on an unknown order id ----------------------------------------

def test_status_unknown_order_id_raises():
    solver = Solver()
    with pytest.raises(KeyError):
        solver.status("no-such-order")


# ---- list_statuses is JSON-serializable -------------------------------------

def test_list_statuses_is_json_serializable():
    import json
    solver = Solver()
    solver.submit(intent())
    solver.submit(intent(to_chain="Dogecoin"))
    solver.process_all()
    json.dumps(solver.list_statuses())  # must not raise
