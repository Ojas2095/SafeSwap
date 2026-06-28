"""SafeSwap.plan(intent) — the safety orchestrator. Quote, then run the gate
pipeline, short-circuiting on the first failure. Returns a SwapPlan with a verdict."""
from dataclasses import dataclass
from typing import List, Optional

from .intent import SwapIntent
from .quote import quote, Quote, DEFAULT_PRICES
from .gates import GATES, GateResult
from .clients import (
    MockPriceFeed, MockDepegFeed, MockRouteProvider, MockEscrowStatus,
    DEFAULT_CHAINS,
)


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
    """The orchestrator. Inject feeds to simulate real-world conditions (depeg,
    slippage). Data sources are pluggable via `clients` — a dict with keys
    `price`, `depeg`, `route`, `escrow`. Any key omitted falls back to its Mock*
    default, which reproduces v0 behavior. The legacy `prices=` and
    `supported_chains=` kwargs configure those Mock defaults, so old callers
    keep working unchanged.
    """

    def __init__(self, prices: Optional[dict] = None, realized_slippage_bps: int = 0,
                 supported_chains=None, fee_bps: int = 10, peg_tol: float = 0.005,
                 clients: Optional[dict] = None):
        self.realized_slippage_bps = realized_slippage_bps
        self.fee_bps = fee_bps
        self.peg_tol = peg_tol

        # Default client set, configured from the legacy kwargs. `prices=` feeds
        # both the price feed (quote) and the depeg feed; `supported_chains=`
        # feeds escrow. An explicit `clients` dict overrides per key.
        defaults = {
            "price": MockPriceFeed(prices),
            "depeg": MockDepegFeed(prices),
            "route": MockRouteProvider(),
            "escrow": MockEscrowStatus(supported_chains),
        }
        if clients:
            defaults.update(clients)
        self.clients = defaults

    def plan(self, intent: SwapIntent) -> SwapPlan:
        # Materialize the price map the quote needs from the price feed.
        tokens = {intent.from_token, intent.to_token}
        prices = {t: self.clients["price"].price(t) for t in tokens}
        q = quote(intent, prices, self.fee_bps)
        ctx = {
            "quote": q,
            "prices": prices,
            "clients": self.clients,
            "realized_slippage_bps": self.realized_slippage_bps,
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
