"""Solver — the thing that escrows both legs and releases atomically.

v0 ships a local stub: it confirms a SAFE plan would settle. A real solver
implements `settle(plan)` over switchboard escrow + a chain adapter, runs on
anyone's hardware, and earns the fee. The network is everyone's machines.

`Solver` is the loop around it: submit a signed intent (it enters an in-memory
queue), then process_all() runs the SafeSwap orchestrator over each, settling
the SAFE ones and refusing the BLOCKED ones — funds untouched. Pure stdlib,
synchronous; statuses are queryable per-order and in bulk.
"""
import itertools
from dataclasses import dataclass, field
from typing import Optional


@dataclass
class Settlement:
    settled: bool
    detail: str

    def to_dict(self) -> dict:
        return {"settled": self.settled, "detail": self.detail}


class LocalEscrowSolver:
    name = "local-escrow-stub"

    def settle(self, plan) -> Settlement:
        if not plan.safe:
            return Settlement(False, "Plan blocked by a safety gate — not settled, funds untouched.")
        i, q = plan.intent, plan.quote
        return Settlement(
            True,
            f"Escrowed both chains and released atomically (stub): "
            f"{i.amount} {i.from_token} on {i.from_chain} → {q.amount_out:.6g} {i.to_token} on {i.to_chain}.",
        )


@dataclass
class Order:
    """A queued intent and its evolving status. JSON-serializable via to_dict()."""
    order_id: str
    intent: object  # SwapIntent
    status: str = "queued"  # queued -> settled | blocked
    plan: Optional[object] = None  # SwapPlan, set once processed
    settlement: Optional[Settlement] = None

    def to_dict(self) -> dict:
        return {
            "order_id": self.order_id,
            "status": self.status,
            "intent": self.intent.to_dict(),
            "plan": self.plan.to_dict() if self.plan is not None else None,
            "settlement": self.settlement.to_dict() if self.settlement is not None else None,
        }


class Solver:
    """The solver loop: queue signed intents, run the safety orchestrator over
    each, and settle only the SAFE ones. A BLOCKED plan is recorded "blocked"
    and never escrowed — both-or-neither, and "neither" leaves funds untouched.

    Inject `orchestrator` (a configured SafeSwap) to simulate conditions like a
    depeg, or `escrow` (a settlement backend) to swap in a real solver.
    """

    def __init__(self, orchestrator=None, escrow=None):
        # Import here so the LocalEscrowSolver-only API stays import-light.
        from . import SafeSwap
        self.orchestrator = orchestrator if orchestrator is not None else SafeSwap()
        self.escrow = escrow if escrow is not None else LocalEscrowSolver()
        self._queue: list[str] = []
        self._orders: dict[str, Order] = {}
        self._ids = itertools.count(1)

    def submit(self, intent) -> str:
        """Enqueue a signed intent. Returns its order id; status starts 'queued'."""
        order_id = f"ord-{next(self._ids):06d}"
        self._orders[order_id] = Order(order_id, intent)
        self._queue.append(order_id)
        return order_id

    def process_all(self) -> int:
        """Run the orchestrator over every queued intent and settle the safe ones.

        Returns the number of orders processed. Drains the queue, so calling it
        again with nothing queued is a no-op (returns 0).
        """
        processed = 0
        while self._queue:
            order_id = self._queue.pop(0)
            self._process_one(self._orders[order_id])
            processed += 1
        return processed

    def _process_one(self, order: Order) -> None:
        plan = self.orchestrator.plan(order.intent)
        order.plan = plan
        if plan.safe:
            settlement = self.escrow.settle(plan)
            order.settlement = settlement
            # settle() should succeed for a safe plan; reflect reality if not.
            order.status = "settled" if settlement.settled else "blocked"
        else:
            # Blocked by a safety gate — do NOT escrow. Funds untouched.
            order.status = "blocked"

    def status(self, order_id: str) -> dict:
        """Status for one order. Raises KeyError on an unknown id."""
        return self._orders[order_id].to_dict()

    def list_statuses(self) -> list:
        """All orders, in submission order. JSON-serializable."""
        return [self._orders[oid].to_dict() for oid in self._orders]
