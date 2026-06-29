"""Universal connector layer — ingest ANY external quote/liquidity/bridge API.

SafeSwap's gates and solver speak one shape: an intent in, a normalized quote
out. The outside world does not — 0x, 1inch, LiFi, Socket, a CEX desk all return
different JSON. This module is the seam. A ``Connector`` adapts one external
source to a single contract:

    name : str                    # stable identifier, appears in the quote
    kind : "aggregator"|"bridge"|"cex"
    supports(intent) -> bool      # can this source serve this intent?
    quote(intent)    -> dict|None # {"out", "fee", "connector", "kind", ...} or None

A ``ConnectorRegistry`` holds many connectors, lists them, finds the *best* quote
across all that support an intent (best == highest ``out`` amount, net of the
source's own fee, which is already folded into ``out``), and ``route``s the intent
to the winning connector.

``MockAggregator`` is deterministic, for tests and offline demos. ``ZeroEx``,
``OneInch``, ``LiFi`` and ``Socket`` are real-endpoint HTTP skeletons that are
**import-safe and network-GUARDED**: constructing one never raises, never opens a
socket at import time, and offline (no key / no network) it cleanly reports
unsupported and yields no quote so the registry simply skips it. Pure stdlib —
``urllib`` only, and only when actually online.

``kind`` taxonomy used here:
  * aggregator — a same-chain DEX aggregator (0x, 1inch): best price for a swap
    on one chain; does not move value across chains.
  * bridge — a cross-chain liquidity/bridge router (LiFi, Socket): the only kind
    that can serve a cross-chain intent (``from_chain != to_chain``).
  * cex — a centralized-exchange desk quote.
"""
from __future__ import annotations

import json
from typing import Optional, Protocol, runtime_checkable

KINDS = ("aggregator", "bridge", "cex")


# --- the contract ---------------------------------------------------------

@runtime_checkable
class Connector(Protocol):
    """One external quote/liquidity/bridge source, normalized to SafeSwap shape.

    Implementations expose a ``name`` and a ``kind`` (one of ``KINDS``),
    ``supports(intent) -> bool`` (can this source serve this intent at all?) and
    ``quote(intent) -> dict | None`` returning at least an ``out`` amount and a
    ``fee``, plus ``connector`` and ``kind`` for attribution. ``quote`` returns
    ``None`` when the source can't or won't price the intent (e.g. unsupported,
    or offline) — never raises for an ordinary miss.
    """
    name: str
    kind: str

    def supports(self, intent) -> bool: ...

    def quote(self, intent) -> Optional[dict]: ...


def _is_cross_chain(intent) -> bool:
    """A cross-chain intent moves value between two distinct chains."""
    return intent.from_chain != intent.to_chain


def _normalize(name: str, kind: str, out: float, fee: float, **extra) -> dict:
    """Shape a connector's reading into the canonical quote dict.

    The output amount is carried under BOTH ``out`` (this module's native key)
    and ``amount_out`` (the cross-part routing/connector contract's key) so a
    quote produced here is readable by either consumer without translation.
    """
    out = float(out)
    q = {
        "connector": name,
        "kind": kind,
        "out": out,
        "amount_out": out,
        "fee": float(fee),
    }
    q.update(extra)
    return q


# --- deterministic reference connector ------------------------------------

class MockAggregator:
    """A deterministic connector for tests and offline demos.

    Returns a fixed ``out``/``fee`` regardless of the intent's amount, so quotes
    are reproducible and comparisons across connectors are predictable. ``kind``
    defaults to ``aggregator``; pass ``kind="bridge"`` (with
    ``supports_cross_chain=True``) to stand in for a bridge in tests.

    ``supports_cross_chain`` controls whether a cross-chain intent is served:
    aggregators are same-chain only, so the default for an ``aggregator`` kind is
    to refuse a cross-chain leg unless explicitly allowed.
    """

    def __init__(self, name: str = "mock", out: float = 100.0, fee: float = 0.0,
                 kind: str = "aggregator", supports_cross_chain: Optional[bool] = None):
        if kind not in KINDS:
            raise ValueError(f"kind must be one of {KINDS}, got {kind!r}")
        self.name = name
        self.kind = kind
        self._out = float(out)
        self._fee = float(fee)
        # A bridge defaults to serving cross-chain; an aggregator/cex does not,
        # unless the caller overrides explicitly.
        if supports_cross_chain is None:
            supports_cross_chain = (kind == "bridge")
        self._supports_cross_chain = bool(supports_cross_chain)

    def supports(self, intent) -> bool:
        if _is_cross_chain(intent):
            return self._supports_cross_chain
        return True

    def quote(self, intent) -> Optional[dict]:
        if not self.supports(intent):
            return None
        return _normalize(self.name, self.kind, self._out, self._fee)


# --- network-guarded HTTP skeletons ---------------------------------------

class _HttpConnector:
    """Base for real-endpoint HTTP connectors — import-safe, network-guarded.

    Subclasses set ``name``, ``kind``, ``_HOST`` (the real API host) and a
    ``_path``/query builder. The base guarantees:

      * construction never opens a socket and never raises (no key, no network);
      * ``offline=True`` (the default in tests, and whenever no api key/session
        is configured) makes ``supports`` False and ``quote`` return ``None`` —
        the registry skips it;
      * when online, ``quote`` does a single best-effort ``urllib`` GET and
        normalizes the response; ANY failure (network, HTTP error, bad JSON,
        missing field) degrades to ``None`` rather than propagating.

    The real endpoint shape lives in ``endpoint()`` and ``_build_url`` so the
    connector is wired correctly the instant a key/network is supplied.
    """

    name = "http"
    kind = "aggregator"
    _HOST = "https://example.invalid"

    def __init__(self, api_key: Optional[str] = None, offline: bool = False,
                 timeout: float = 5.0):
        self.api_key = api_key
        self.timeout = timeout
        # Offline if explicitly asked, OR if there is nothing to authenticate a
        # live call with. This keeps the default import path fully offline and
        # socket-free; a real deployment passes a key (and offline=False).
        self.offline = bool(offline) or api_key is None

    # -- real endpoint shape (always available, even offline) --------------

    def endpoint(self) -> str:
        """The real API base host, e.g. ``https://api.0x.org``."""
        return self._HOST

    def _build_url(self, intent) -> str:
        """Build the real request URL for this intent. Overridden per source."""
        raise NotImplementedError

    def _parse(self, payload: dict, intent) -> Optional[dict]:
        """Map the source's JSON response onto the canonical quote dict."""
        raise NotImplementedError

    # -- contract ----------------------------------------------------------

    def supports(self, intent) -> bool:
        if self.offline:
            return False
        # Aggregators are same-chain only; bridges serve cross-chain.
        if self.kind == "bridge":
            return True
        return not _is_cross_chain(intent)

    def quote(self, intent) -> Optional[dict]:
        if not self.supports(intent):
            return None
        try:
            payload = self._get(self._build_url(intent))
            if payload is None:
                return None
            return self._parse(payload, intent)
        except Exception:
            # Any live failure degrades to "no quote" — never propagate, so a
            # flaky API can never break routing across the other connectors.
            return None

    def _get(self, url: str) -> Optional[dict]:
        """Best-effort GET returning parsed JSON, or None. Network-guarded:
        nothing here runs unless we are online (supports() gated quote())."""
        # Imported lazily so importing this module never pulls urllib's network
        # machinery into the import graph, and so offline paths are socket-free.
        import urllib.request

        headers = {"Accept": "application/json", "User-Agent": "SafeSwap/0.0"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
            headers["0x-api-key"] = self.api_key  # 0x v2 header form
        req = urllib.request.Request(url, headers=headers)
        with urllib.request.urlopen(req, timeout=self.timeout) as resp:
            raw = resp.read()
        return json.loads(raw)


class ZeroEx(_HttpConnector):
    """0x Swap API (same-chain DEX aggregator).

    Real shape: ``GET https://api.0x.org/swap/permit2/quote?chainId=&sellToken=
    &buyToken=&sellAmount=`` with the ``0x-api-key`` header; the response carries
    ``buyAmount`` (out, in buy-token base units) and a ``fees`` block.
    """
    name = "0x"
    kind = "aggregator"
    _HOST = "https://api.0x.org"

    def _build_url(self, intent) -> str:
        from urllib.parse import urlencode
        params = {
            "chainId": _chain_id(intent.from_chain),
            "sellToken": intent.from_token,
            "buyToken": intent.to_token,
            "sellAmount": _to_base_units(intent.amount),
        }
        return f"{self._HOST}/swap/permit2/quote?{urlencode(params)}"

    def _parse(self, payload: dict, intent) -> Optional[dict]:
        if "buyAmount" not in payload:
            return None
        out = _from_base_units(payload["buyAmount"])
        fee = _zeroex_fee(payload)
        return _normalize(self.name, self.kind, out, fee, raw=payload)


class OneInch(_HttpConnector):
    """1inch Swap API v6 (same-chain DEX aggregator).

    Real shape: ``GET https://api.1inch.dev/swap/v6.0/{chainId}/quote?src=&dst=
    &amount=`` with a Bearer token; the response carries ``dstAmount`` (out).
    """
    name = "1inch"
    kind = "aggregator"
    _HOST = "https://api.1inch.dev"

    def _build_url(self, intent) -> str:
        from urllib.parse import urlencode
        chain_id = _chain_id(intent.from_chain)
        params = {
            "src": intent.from_token,
            "dst": intent.to_token,
            "amount": _to_base_units(intent.amount),
        }
        return f"{self._HOST}/swap/v6.0/{chain_id}/quote?{urlencode(params)}"

    def _parse(self, payload: dict, intent) -> Optional[dict]:
        if "dstAmount" not in payload:
            return None
        out = _from_base_units(payload["dstAmount"])
        return _normalize(self.name, self.kind, out, 0.0, raw=payload)


class LiFi(_HttpConnector):
    """LI.FI cross-chain routing API (bridge).

    Real shape: ``GET https://li.quest/v1/quote?fromChain=&toChain=&fromToken=
    &toToken=&fromAmount=&fromAddress=``; the response's ``estimate`` carries
    ``toAmount`` (out) and ``feeCosts`` (bridge + gas fees).
    """
    name = "lifi"
    kind = "bridge"
    _HOST = "https://li.quest"

    def __init__(self, api_key: Optional[str] = None, offline: bool = False,
                 timeout: float = 5.0):
        # LI.FI's quote endpoint is usable WITHOUT a key, so unlike the base
        # connector "no key" does not force offline here: an explicit
        # offline=False is honored even keyless. The default (offline=True in
        # tests / no explicit opt-in) still keeps the import path socket-free.
        self.api_key = api_key
        self.timeout = timeout
        self.offline = bool(offline)

    def _build_url(self, intent) -> str:
        from urllib.parse import urlencode
        params = {
            "fromChain": _chain_id(intent.from_chain),
            "toChain": _chain_id(intent.to_chain),
            "fromToken": intent.from_token,
            "toToken": intent.to_token,
            "fromAmount": _to_base_units(intent.amount),
        }
        return f"{self._HOST}/v1/quote?{urlencode(params)}"

    def _parse(self, payload: dict, intent) -> Optional[dict]:
        est = payload.get("estimate") or {}
        if "toAmount" not in est:
            return None
        out = _from_base_units(est["toAmount"])
        fee = _lifi_fee(est)
        return _normalize(self.name, self.kind, out, fee, raw=payload)


class Socket(_HttpConnector):
    """Socket / Bungee cross-chain bridge aggregator (bridge).

    Real shape: ``GET https://api.socket.tech/v2/quote?fromChainId=&toChainId=
    &fromTokenAddress=&toTokenAddress=&fromAmount=&userAddress=&...`` with an
    ``API-KEY`` header; ``result.routes[0].toAmount`` is the out amount.
    """
    name = "socket"
    kind = "bridge"
    _HOST = "https://api.socket.tech"

    def _build_url(self, intent) -> str:
        from urllib.parse import urlencode
        params = {
            "fromChainId": _chain_id(intent.from_chain),
            "toChainId": _chain_id(intent.to_chain),
            "fromTokenAddress": intent.from_token,
            "toTokenAddress": intent.to_token,
            "fromAmount": _to_base_units(intent.amount),
            "sort": "output",
            "singleTxOnly": "true",
        }
        return f"{self._HOST}/v2/quote?{urlencode(params)}"

    def _parse(self, payload: dict, intent) -> Optional[dict]:
        result = payload.get("result") or {}
        routes = result.get("routes") or []
        if not routes or "toAmount" not in routes[0]:
            return None
        out = _from_base_units(routes[0]["toAmount"])
        fee = float(routes[0].get("totalGasFeesInUsd", 0.0) or 0.0)
        return _normalize(self.name, self.kind, out, fee, raw=payload)


# --- small shape helpers (best-effort, real-API base units) ---------------

# A few well-known EVM chain ids so the HTTP skeletons build a real URL when
# online. Non-EVM / unknown chains fall back to a passthrough string.
_CHAIN_IDS = {
    "Ethereum": 1, "Base": 8453, "Arbitrum": 42161,
    "Optimism": 10, "Polygon": 137,
}


def _chain_id(chain: str):
    return _CHAIN_IDS.get(chain, chain)


def _to_base_units(amount: float, decimals: int = 18) -> str:
    """Human amount -> integer base-unit string the real APIs expect."""
    return str(int(round(float(amount) * (10 ** decimals))))


def _from_base_units(value, decimals: int = 18) -> float:
    """Integer base-unit string/int from an API -> human float."""
    return float(int(value)) / (10 ** decimals)


def _zeroex_fee(payload: dict) -> float:
    fees = payload.get("fees") or {}
    block = fees.get("integratorFee") or fees.get("zeroExFee") or {}
    amt = block.get("amount") if isinstance(block, dict) else None
    try:
        return _from_base_units(amt) if amt is not None else 0.0
    except Exception:
        return 0.0


def _lifi_fee(estimate: dict) -> float:
    total = 0.0
    for fc in estimate.get("feeCosts", []) or []:
        try:
            total += float(fc.get("amountUSD", 0.0) or 0.0)
        except Exception:
            pass
    return total


# --- registry: collect, compare, route ------------------------------------

class ConnectorRegistry:
    """A set of connectors, with best-quote selection and routing.

    ``register`` adds a connector (order is preserved for ``list``). ``best_quote``
    asks every connector that ``supports`` the intent for a quote and returns the
    one with the highest ``out`` amount — ``None`` if no connector can serve it.
    ``route`` returns the winning ``(connector, quote)`` pair (``(None, None)`` if
    none can serve it), so the caller knows *who* to settle through.

    Connectors that yield ``None`` (offline HTTP skeletons, unsupported legs) are
    silently skipped — a registry of mostly-offline connectors still routes
    cleanly through whichever ones return a quote.
    """

    def __init__(self):
        self._connectors: list = []

    def register(self, connector) -> None:
        """Add a connector. Returns nothing; preserves registration order."""
        self._connectors.append(connector)

    def list(self) -> list:
        """All registered connectors, in registration order."""
        return list(self._connectors)

    def _candidates(self, intent):
        """Yield ``(connector, quote)`` for every connector that prices the intent."""
        for c in self._connectors:
            try:
                if not c.supports(intent):
                    continue
                q = c.quote(intent)
            except Exception:
                # A misbehaving connector must never break routing.
                continue
            if q is None:
                continue
            yield c, q

    def best_quote(self, intent) -> Optional[dict]:
        """The highest-``out`` quote across all supporting connectors, or None."""
        result = self.route(intent)
        return result[1]

    def route(self, intent):
        """Pick the connector with the best (highest ``out``) quote.

        Returns ``(connector, quote)``, or ``(None, None)`` when no registered
        connector can serve the intent.
        """
        best_c = None
        best_q = None
        for c, q in self._candidates(intent):
            if best_q is None or q["out"] > best_q["out"]:
                best_c, best_q = c, q
        if best_q is None:
            return (None, None)
        return (best_c, best_q)


# --- default registry ------------------------------------------------------

def make_default_registry(offline: bool = True, api_keys: Optional[dict] = None) -> ConnectorRegistry:
    """A ready-to-use registry: deterministic mocks + the HTTP skeleton set.

    Always includes two deterministic mocks — a same-chain aggregator and a
    cross-chain bridge — so the registry produces a sane quote for both same- and
    cross-chain intents even with no network (the tests and the offline demo path).
    The four HTTP connectors (0x, 1inch, LiFi, Socket) are registered too; offline
    they no-op and are skipped, and online (``offline=False`` plus the matching key
    in ``api_keys``) they contribute real quotes.

    ``api_keys`` maps connector name -> key, e.g. ``{"0x": "...", "1inch": "..."}``.
    """
    api_keys = api_keys or {}
    reg = ConnectorRegistry()

    # Deterministic offline-capable connectors so routing always has a winner.
    reg.register(MockAggregator(name="mock-dex", kind="aggregator",
                                out=100.0, fee=0.1))
    reg.register(MockAggregator(name="mock-bridge", kind="bridge",
                                out=98.0, fee=0.5, supports_cross_chain=True))

    # Real-endpoint HTTP skeletons — import-safe, network-guarded.
    reg.register(ZeroEx(api_key=api_keys.get("0x"), offline=offline))
    reg.register(OneInch(api_key=api_keys.get("1inch"), offline=offline))
    reg.register(LiFi(api_key=api_keys.get("lifi"), offline=offline))
    reg.register(Socket(api_key=api_keys.get("socket"), offline=offline))

    return reg


def default_registry() -> ConnectorRegistry:
    """No-argument, offline-ready default registry.

    A thin alias over ``make_default_registry(offline=True)`` — the zero-arg
    entrypoint the cross-part integration contract expects. Online deployments
    call ``make_default_registry(offline=False, api_keys=...)`` directly.
    """
    return make_default_registry(offline=True)


__all__ = [
    "Connector",
    "ConnectorRegistry",
    "MockAggregator",
    "ZeroEx",
    "OneInch",
    "LiFi",
    "Socket",
    "make_default_registry",
    "default_registry",
    "KINDS",
]
