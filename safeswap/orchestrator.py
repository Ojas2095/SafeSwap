"""SafeSwap.plan(intent) — the safety orchestrator. Quote, then run the gate
pipeline, short-circuiting on the first failure. Returns a SwapPlan with a verdict."""
from dataclasses import dataclass
from typing import List, Optional

from .intent import SwapIntent
from .quote import quote, Quote, DEFAULT_PRICES
from .gates import GATES, GateResult

DEFAULT_CHAINS = {"Ethereum", "Base", "Arbitrum", "Optimism", "Polygon", "Solana"}


@dataclass
class SwapPlan:
    intent: SwapIntent
    quote: Quote
    gates: List[GateResult]
    safe: bool
    verdict: str

    def to_dict(self) -> dict:
        return {
            "verdict": self.verdict,
            "safe": self.safe,
            "intent": self.intent.to_dict(),
            "quote": self.quote.to_dict(),
            "gates": [g.to_dict() for g in self.gates],
        }


class SafeSwap:
    """The orchestrator. Inject feeds to simulate real-world conditions (depeg, slippage)."""

    def __init__(self, prices: Optional[dict] = None, realized_slippage_bps: int = 0,
                 supported_chains=None, fee_bps: int = 10, peg_tol: float = 0.005):
        self.prices = dict(DEFAULT_PRICES)
        if prices:
            self.prices.update(prices)
        self.realized_slippage_bps = realized_slippage_bps
        self.supported_chains = set(supported_chains) if supported_chains else set(DEFAULT_CHAINS)
        self.fee_bps = fee_bps
        self.peg_tol = peg_tol

    def plan(self, intent: SwapIntent) -> SwapPlan:
        q = quote(intent, self.prices, self.fee_bps)
        ctx = {
            "quote": q,
            "prices": self.prices,
            "realized_slippage_bps": self.realized_slippage_bps,
            "supported_chains": self.supported_chains,
            "peg_tol": self.peg_tol,
        }
        results: List[GateResult] = []
        safe = True
        for gate in GATES:
            result = gate(intent, ctx)
            results.append(result)
            if not result.passed:
                safe = False
                break  # first failure aborts — nothing moves
        return SwapPlan(intent, q, results, safe, "SAFE" if safe else "BLOCKED")
