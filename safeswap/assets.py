"""Token registry — the asset universe SafeSwap can price and route.

Each token is an `Asset` tagged with a `kind`:

  * ``stable`` — a USD stablecoin, expected to sit on its $1 peg
    (USDT, USDC, DAI, USDP, TUSD, FRAX, PYUSD).
  * ``major``  — a deep-liquidity non-stable anchor (ETH, BTC, WBTC).
  * ``other``  — anything else (exotics, long-tail tokens).

`kind` drives routing: stable/major tokens are *liquid anchors* you can route
to directly, while a pair of ``other`` tokens needs a stable bridge hop.

This module is the single source of truth for USD prices. ``quote.DEFAULT_PRICES``
is derived from it, and the five legacy tokens (ETH, WBTC, USDC, USDT, DAI) keep
their exact v0 prices so every existing test stays green. New tokens may be
added freely via ``register`` without disturbing those.
"""
from dataclasses import dataclass

STABLE = "stable"
MAJOR = "major"
OTHER = "other"
_KINDS = (STABLE, MAJOR, OTHER)


@dataclass
class Asset:
    symbol: str
    kind: str  # one of STABLE | MAJOR | OTHER
    usd: float  # spot price in USD

    @property
    def is_stable(self) -> bool:
        return self.kind == STABLE


# The seed universe. Legacy tokens (ETH=3400, WBTC=96000, USDC/USDT/DAI=1.0)
# carry their exact v0 prices — these back the DEFAULT_PRICES contract. BTC and
# WBTC share a price so a BTC<->WBTC swap is at par. Stables all sit on peg.
_SEED = [
    # stablecoins
    Asset("USDT", STABLE, 1.0),
    Asset("USDC", STABLE, 1.0),
    Asset("DAI", STABLE, 1.0),
    Asset("USDP", STABLE, 1.0),
    Asset("TUSD", STABLE, 1.0),
    Asset("FRAX", STABLE, 1.0),
    Asset("PYUSD", STABLE, 1.0),
    # majors
    Asset("ETH", MAJOR, 3400.0),
    Asset("BTC", MAJOR, 96000.0),
    Asset("WBTC", MAJOR, 96000.0),
    # long-tail tokens — the "arbitrary" universe beyond the v0 anchors. These
    # are priced in the registry but deliberately NOT in DEFAULT_PRICES (the
    # legacy five-token map), so the catalog can price a token the static v0 map
    # never knew about. Add more here freely, or at runtime via register().
    Asset("LINK", OTHER, 18.0),
    Asset("UNI", OTHER, 12.0),
    Asset("AAVE", OTHER, 95.0),
]

# symbol -> Asset. A dict so register() can add or overwrite in place.
_REGISTRY: dict[str, Asset] = {}


def _reset() -> None:
    """Reseed the registry to its default universe. Used at import; exposed for
    tests that want a clean slate."""
    _REGISTRY.clear()
    for a in _SEED:
        _REGISTRY[a.symbol] = Asset(a.symbol, a.kind, a.usd)


_reset()


def register(symbol: str, kind: str, price: float) -> Asset:
    """Add (or overwrite) a token in the universe and return its Asset.

    `kind` must be one of stable|major|other. This is how arbitrary tokens —
    the long tail beyond the seed set — enter the registry.
    """
    if kind not in _KINDS:
        raise ValueError(f"kind must be one of {_KINDS}, got {kind!r}")
    if price <= 0:
        raise ValueError(f"price must be positive, got {price}")
    a = Asset(symbol, kind, float(price))
    _REGISTRY[symbol] = a
    return a


def get(symbol: str) -> Asset:
    """Return the Asset for `symbol`, or raise KeyError if unknown."""
    return _REGISTRY[symbol]


def price(symbol: str) -> float:
    """USD price of `symbol`. Raises KeyError for an unknown token (mirrors the
    dict-miss behavior the rest of the codebase relies on)."""
    return _REGISTRY[symbol].usd


def is_stable(symbol: str) -> bool:
    """True iff `symbol` is a registered stablecoin. Unknown tokens are not
    stable (returns False rather than raising — callers gate on this freely)."""
    a = _REGISTRY.get(symbol)
    return a is not None and a.kind == STABLE


def is_known(symbol: str) -> bool:
    return symbol in _REGISTRY


def all_assets() -> list[Asset]:
    """Every Asset in the universe, as a fresh list."""
    return list(_REGISTRY.values())


def stables() -> list[Asset]:
    """Just the stablecoins, in registration order."""
    return [a for a in _REGISTRY.values() if a.kind == STABLE]


def default_prices() -> dict:
    """The legacy DEFAULT_PRICES map, sourced from the registry so prices never
    drift between the two. Exactly the five v0 tokens, in their original order."""
    legacy = ("ETH", "WBTC", "USDC", "USDT", "DAI")
    return {sym: _REGISTRY[sym].usd for sym in legacy}
