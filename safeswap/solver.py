"""Solver — the thing that escrows both legs and releases atomically.

v0 ships a local stub: it confirms a SAFE plan would settle. A real solver
implements `settle(plan)` over switchboard escrow + a chain adapter, runs on
anyone's hardware, and earns the fee. The network is everyone's machines.
"""
from dataclasses import dataclass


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
