"""SafeSwap — a safety-first cross-chain swap orchestrator.

Every swap is both legs or neither. The orchestrator runs a pipeline of safety
gates over an intent and refuses the trade if any gate fails — before funds move.
"""
from .intent import SwapIntent
from .quote import Quote, quote
from .gates import GateResult
from .orchestrator import SafeSwap, SwapPlan

__all__ = ["SwapIntent", "Quote", "quote", "GateResult", "SafeSwap", "SwapPlan"]
__version__ = "0.0.1"
