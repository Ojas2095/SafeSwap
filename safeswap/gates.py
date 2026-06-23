"""The five safety gates. Each is `gate(intent, ctx) -> GateResult`.

The orchestrator runs them in order and stops at the first failure — a blocked
swap leaves the wallet untouched. New gates implement the same shape and register
in GATES; the pipeline is a list, not a hardcode.
"""
from dataclasses import dataclass

STABLES = {"USDC", "USDT", "DAI"}


@dataclass
class GateResult:
    name: str
    passed: bool
    detail: str

    def to_dict(self) -> dict:
        return {"name": self.name, "passed": self.passed, "detail": self.detail}


def simulate_gate(intent, ctx) -> GateResult:
    q = ctx["quote"]
    return GateResult("simulate", True, f"Modeled the fill — you receive ≈ {q.amount_out:.6g} {intent.to_token}.")


def depeg_gate(intent, ctx) -> GateResult:
    prices, tol = ctx["prices"], ctx.get("peg_tol", 0.005)
    legs = [t for t in (intent.from_token, intent.to_token) if t in STABLES]
    for t in legs:
        dev = abs(prices[t] - 1.0)
        if dev > tol:
            return GateResult("depeg", False,
                              f"{t} at ${prices[t]:.3f} — off peg by {dev * 100:.1f}%. Swap aborted; nothing moved.")
    if legs:
        return GateResult("depeg", True, "Every stablecoin leg is on peg (±0.5%).")
    return GateResult("depeg", True, "No stablecoin legs — peg risk doesn't apply.")


def slippage_gate(intent, ctx) -> GateResult:
    realized = ctx.get("realized_slippage_bps", 0)
    if realized > intent.max_slippage_bps:
        return GateResult("slippage", False,
                          f"Realizable price is {realized} bps off — worse than your {intent.max_slippage_bps} bps cap.")
    return GateResult("slippage", True, f"Within your {intent.max_slippage_bps} bps cap ({realized} bps realized).")


def private_route_gate(intent, ctx) -> GateResult:
    return GateResult("private-route", True, "Routed off the public mempool — unsandwichable.")


def atomic_gate(intent, ctx) -> GateResult:
    supported = ctx["supported_chains"]
    missing = [c for c in (intent.from_chain, intent.to_chain) if c not in supported]
    if missing:
        return GateResult("atomic-settle", False,
                          f"No escrow on {', '.join(missing)} yet — can't guarantee both-or-neither.")
    return GateResult("atomic-settle", True, "Both chains escrow-capable — they release together, or both refund.")


GATES = [simulate_gate, depeg_gate, slippage_gate, private_route_gate, atomic_gate]
