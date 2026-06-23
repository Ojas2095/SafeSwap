"""Quote — expected output, rate, and fee. v0 uses a static price map; v1 wires `quoter`."""
from dataclasses import dataclass

DEFAULT_PRICES = {"ETH": 3400.0, "WBTC": 96000.0, "USDC": 1.0, "USDT": 1.0, "DAI": 1.0}


@dataclass
class Quote:
    amount_in: float
    in_usd: float
    fee_usd: float
    amount_out: float
    rate: float
    from_token: str
    to_token: str

    def to_dict(self) -> dict:
        return {
            "amount_in": self.amount_in,
            "in_usd": self.in_usd,
            "fee_usd": self.fee_usd,
            "amount_out": self.amount_out,
            "rate": self.rate,
            "from_token": self.from_token,
            "to_token": self.to_token,
        }


def quote(intent, prices, fee_bps: int = 10) -> Quote:
    """Price the swap. fee_bps spans both legs (10 bps = 0.1%)."""
    pf = prices[intent.from_token]
    pt = prices[intent.to_token]
    in_usd = intent.amount * pf
    fee_usd = in_usd * fee_bps / 10_000.0
    amount_out = (in_usd - fee_usd) / pt
    return Quote(intent.amount, in_usd, fee_usd, amount_out, pf / pt, intent.from_token, intent.to_token)
