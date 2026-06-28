"""ERC-7683 cross-chain order — a signable intent in the standard's shape.

ERC-7683 standardizes cross-chain intents around a `CrossChainOrder` carrying the
user, the origin chain, an open deadline (latest time the order may be opened on
the origin) and a fill deadline (latest time it may be filled on the destination),
plus an opaque `orderData` keyed by `orderDataType`. Here `orderData` is the
SafeSwap swap leg (from/to tokens, amount in, min amount out, the two chains).

Pure stdlib: we shape the order, emit EIP-712 typed data a wallet could sign, and
validate it. We do not hash or sign — no web3, no eth-account.
"""
from dataclasses import dataclass


@dataclass
class CrossChainOrder:
    # ERC-7683 envelope
    user: str
    origin_chain_id: int
    open_deadline: int
    fill_deadline: int
    order_data_type: str
    # SafeSwap order data (the swap leg)
    from_token: str
    to_token: str
    amount_in: float
    min_amount_out: float
    origin_chain: str
    dest_chain: str

    def to_dict(self) -> dict:
        return {
            "user": self.user,
            "origin_chain_id": self.origin_chain_id,
            "open_deadline": self.open_deadline,
            "fill_deadline": self.fill_deadline,
            "order_data_type": self.order_data_type,
            "from_token": self.from_token,
            "to_token": self.to_token,
            "amount_in": self.amount_in,
            "min_amount_out": self.min_amount_out,
            "origin_chain": self.origin_chain,
            "dest_chain": self.dest_chain,
        }

    @classmethod
    def from_dict(cls, d: dict) -> "CrossChainOrder":
        return cls(
            user=d["user"],
            origin_chain_id=d["origin_chain_id"],
            open_deadline=d["open_deadline"],
            fill_deadline=d["fill_deadline"],
            order_data_type=d["order_data_type"],
            from_token=d["from_token"],
            to_token=d["to_token"],
            amount_in=d["amount_in"],
            min_amount_out=d["min_amount_out"],
            origin_chain=d["origin_chain"],
            dest_chain=d["dest_chain"],
        )


# EIP-712 field descriptors for the CrossChainOrder primary type. The opaque
# orderData is folded inline as the SafeSwap swap leg for a single signable struct.
_PRIMARY_TYPE = "CrossChainOrder"
_ORDER_TYPE_FIELDS = [
    {"name": "user", "type": "address"},
    {"name": "originChainId", "type": "uint256"},
    {"name": "openDeadline", "type": "uint32"},
    {"name": "fillDeadline", "type": "uint32"},
    {"name": "orderDataType", "type": "string"},
    {"name": "fromToken", "type": "string"},
    {"name": "toToken", "type": "string"},
    {"name": "amountIn", "type": "string"},
    {"name": "minAmountOut", "type": "string"},
    {"name": "originChain", "type": "string"},
    {"name": "destChain", "type": "string"},
]
_DOMAIN_FIELDS = [
    {"name": "name", "type": "string"},
    {"name": "version", "type": "string"},
    {"name": "chainId", "type": "uint256"},
    {"name": "verifyingContract", "type": "address"},
]


def eip712_typed_data(order: CrossChainOrder, chain_id: int, verifying_contract: str) -> dict:
    """Render `order` as an EIP-712 typed-data document a wallet can sign.

    Floats (amount_in, min_amount_out) are carried as decimal strings so the
    payload is exact and JSON-safe; on-chain these map to fixed-point uint amounts.
    """
    return {
        "domain": {
            "name": "SafeSwap",
            "version": "1",
            "chainId": chain_id,
            "verifyingContract": verifying_contract,
        },
        "types": {
            "EIP712Domain": _DOMAIN_FIELDS,
            _PRIMARY_TYPE: _ORDER_TYPE_FIELDS,
        },
        "primaryType": _PRIMARY_TYPE,
        "message": {
            "user": order.user,
            "originChainId": order.origin_chain_id,
            "openDeadline": order.open_deadline,
            "fillDeadline": order.fill_deadline,
            "orderDataType": order.order_data_type,
            "fromToken": order.from_token,
            "toToken": order.to_token,
            "amountIn": repr(order.amount_in),
            "minAmountOut": repr(order.min_amount_out),
            "originChain": order.origin_chain,
            "destChain": order.dest_chain,
        },
    }


def validate(order: CrossChainOrder) -> list:
    """Return a list of error strings; empty list means the order is well-formed."""
    errors = []
    if order.amount_in <= 0:
        errors.append(f"amount_in must be positive, got {order.amount_in}")
    if order.min_amount_out <= 0:
        errors.append(f"min_amount_out must be positive, got {order.min_amount_out}")
    if order.open_deadline >= order.fill_deadline:
        errors.append(
            f"open_deadline ({order.open_deadline}) must be before "
            f"fill_deadline ({order.fill_deadline})"
        )
    return errors
