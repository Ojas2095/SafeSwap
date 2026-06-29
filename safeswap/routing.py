"""Routing — pick a path for any-token -> any-token, peg-aware.

A pair of liquid anchors (stable or major) trades directly. A pair where at
least one leg is a liquid anchor also trades directly — the anchor is the venue.
But two long-tail ``other`` tokens have no direct market, so we bridge through a
stablecoin (USDC by default): ``A -> USDC -> B``.

Peg awareness: a stablecoin only counts as a safe hop while it sits on its peg.
If the preferred bridge is off peg we fall back to the next healthy stable; if
none is healthy — or if a leg of the swap is itself an off-peg stable — we
refuse to route at all (RouteError) rather than send funds through a depegged
asset. This mirrors the orchestrator's depeg gate, applied at route-selection
time.
"""
from dataclasses import dataclass, field
from typing import List, Optional

from . import assets

# Preferred stable bridge for exotic pairs. USDC is the deepest stable venue.
BRIDGE = "USDC"
# Fallback bridges, tried in order if the preferred one is off peg.
BRIDGE_FALLBACKS = ["USDT", "DAI", "USDP", "TUSD", "FRAX", "PYUSD"]
# Default peg tolerance (matches the orchestrator's 0.5%).
DEFAULT_PEG_TOL = 0.005


class RouteError(Exception):
    """No safe route exists — e.g. every candidate bridge is off peg, or a leg
    is itself a depegged stablecoin."""


@dataclass
class Route:
    path: List[str]              # token symbols, in order, from -> to
    bridge: Optional[str] = None  # the stable hop, or None for a direct route
    ok: bool = True
    detail: str = ""

    def to_dict(self) -> dict:
        return {
            "path": list(self.path),
            "bridge": self.bridge,
            "ok": self.ok,
            "detail": self.detail,
        }


def _peg_deviation(token: str, peg_prices: dict) -> float:
    """How far `token` sits from its $1 peg, as a fraction. An explicit
    `peg_prices` override wins; otherwise fall back to the registry price."""
    if peg_prices and token in peg_prices:
        px = peg_prices[token]
    elif assets.is_known(token):
        px = assets.price(token)
    else:
        return 0.0
    return abs(px - 1.0)


def _on_peg(token: str, peg_prices: dict, tol: float) -> bool:
    return _peg_deviation(token, peg_prices) <= tol


def _is_liquid_anchor(token: str) -> bool:
    """A token you can route to directly: a registered stable or major."""
    a = assets._REGISTRY.get(token)
    return a is not None and a.kind in (assets.STABLE, assets.MAJOR)


def _choose_bridge(peg_prices: dict, tol: float) -> Optional[str]:
    """Pick the first on-peg stable bridge: preferred BRIDGE, then fallbacks.
    Returns None if every candidate is off peg."""
    for cand in [BRIDGE] + BRIDGE_FALLBACKS:
        if not assets.is_stable(cand):
            continue
        if _on_peg(cand, peg_prices, tol):
            return cand
    return None


def route_for(intent, peg_prices: Optional[dict] = None,
              peg_tol: float = DEFAULT_PEG_TOL) -> Route:
    """Choose a route for `intent` (uses its from_token / to_token).

    `peg_prices` is an optional ``{symbol: usd}`` override of live stable prices,
    used purely for the peg check; when omitted, registry prices are used (every
    seed stable sits on peg, so seed pairs always route).

    Raises RouteError when no safe route exists.
    """
    peg_prices = peg_prices or {}
    src = intent.from_token
    dst = intent.to_token

    # Refuse outright if either leg is an off-peg stablecoin — the swap itself
    # touches a depegged asset, regardless of any bridge.
    for leg in (src, dst):
        if assets.is_stable(leg) and not _on_peg(leg, peg_prices, peg_tol):
            raise RouteError(
                f"{leg} is off peg by {_peg_deviation(leg, peg_prices) * 100:.1f}%"
                f" — refusing to route a swap leg through a depegged stable."
            )

    # Trivial: same token, nothing to route.
    if src == dst:
        return Route([src], bridge=None, ok=True, detail="Same token — no swap needed.")

    # Direct: at least one leg is a liquid anchor (stable or major).
    if _is_liquid_anchor(src) or _is_liquid_anchor(dst):
        return Route([src, dst], bridge=None, ok=True,
                     detail="Direct route via a liquid anchor leg.")

    # Exotic -> exotic: bridge through a healthy stable.
    bridge = _choose_bridge(peg_prices, peg_tol)
    if bridge is None:
        raise RouteError(
            "No on-peg stable bridge available — every candidate "
            f"({BRIDGE}, {', '.join(BRIDGE_FALLBACKS)}) is off peg. Route refused."
        )
    return Route([src, bridge, dst], bridge=bridge, ok=True,
                 detail=f"Exotic pair bridged through {bridge} (on peg).")


# --- quote entrypoint ------------------------------------------------------
# Routing's job ends at choosing a *path*; turning that path into an executable
# quote (an output amount, value-conserved modulo fees) is the natural next step
# the cross-part contract reaches for via routing.quote(swap). We price every hop
# of the chosen route through the asset registry — the single source of USD truth
# — so ANY registered token (not just the v0 anchors) gets a real output amount.

# Per-leg fee, in basis points, applied to each hop of the route. A direct route
# is one hop; a bridged exotic pair is two (src->bridge, bridge->dst), so a
# bridged route naturally costs a little more. 10 bps matches quote.quote()'s
# default and keeps a single-hop quote inside the tests' 5% conservation band.
DEFAULT_FEE_BPS = 10


@dataclass
class RouteQuote:
    """An executable quote for a swap: the chosen route plus priced amounts.

    Carries the output under both ``amount_out`` (the cross-part contract's key)
    and ``out`` (the connector layer's native key) so either consumer can read it
    without translation, mirroring connectors._normalize.
    """
    route: Route
    amount_in: float
    in_usd: float
    fee_usd: float
    amount_out: float
    rate: float
    from_token: str
    to_token: str

    @property
    def out(self) -> float:  # connector-layer alias for amount_out
        return self.amount_out

    @property
    def path(self) -> List[str]:
        return list(self.route.path)

    @property
    def bridge(self) -> Optional[str]:
        return self.route.bridge

    def to_dict(self) -> dict:
        return {
            "route": self.route.to_dict(),
            "amount_in": self.amount_in,
            "in_usd": self.in_usd,
            "fee_usd": self.fee_usd,
            "amount_out": self.amount_out,
            "out": self.amount_out,
            "rate": self.rate,
            "from_token": self.from_token,
            "to_token": self.to_token,
        }


def quote(intent, peg_prices: Optional[dict] = None,
          peg_tol: float = DEFAULT_PEG_TOL,
          fee_bps: int = DEFAULT_FEE_BPS) -> RouteQuote:
    """Quote `intent` end to end: choose a safe route, then price it.

    Picks a route with :func:`route_for` (raising RouteError if none is safe),
    then converts the input amount to USD at the registry price, takes a per-hop
    fee, and converts to the destination token. Value is conserved modulo fees:
    ``amount_out ~= amount * price(from) / price(to)`` net of ``fee_bps`` per hop.

    Works for any token in the asset registry, so an arbitrary token quotes into
    each headline asset. ``peg_prices`` is an optional live-price override passed
    through to the peg check (it does NOT change the conversion math, which uses
    registry spot prices).
    """
    route = route_for(intent, peg_prices=peg_prices, peg_tol=peg_tol)

    src = intent.from_token
    dst = intent.to_token
    pf = assets.price(src)
    pt = assets.price(dst)

    in_usd = float(intent.amount) * pf
    # One fee per hop: a direct route is one hop, a bridged route is two.
    hops = max(1, len(route.path) - 1)
    fee_usd = in_usd * (fee_bps * hops) / 10_000.0
    amount_out = (in_usd - fee_usd) / pt

    return RouteQuote(
        route=route,
        amount_in=float(intent.amount),
        in_usd=in_usd,
        fee_usd=fee_usd,
        amount_out=amount_out,
        rate=pf / pt,
        from_token=src,
        to_token=dst,
    )
