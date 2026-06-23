"""SwapIntent — what you have, what you want, and your limits. You sign it; you don't send."""
from dataclasses import dataclass
from typing import Optional


@dataclass
class SwapIntent:
    from_chain: str
    from_token: str
    amount: float
    to_chain: str
    to_token: str
    max_slippage_bps: int = 50
    deadline_s: Optional[int] = None

    def to_dict(self) -> dict:
        return {
            "from_chain": self.from_chain,
            "from_token": self.from_token,
            "amount": self.amount,
            "to_chain": self.to_chain,
            "to_token": self.to_token,
            "max_slippage_bps": self.max_slippage_bps,
            "deadline_s": self.deadline_s,
        }
