#!/usr/bin/env python3
"""SafeSwap local server — serves web/ and runs the safety orchestrator behind /api.

POST /api/quote   {intent}        -> {quote}
POST /api/swap    {intent, demo?} -> {verdict, safe, quote, gates[], settlement}
GET  /api/history                 -> {history:[tx,...]}  (every swap processed this session)
Pure stdlib. The gates run server-side, so the UI shows real orchestrator output.
"""
from __future__ import annotations

import json
import time
from functools import partial
from http.server import SimpleHTTPRequestHandler
from pathlib import Path

from safeswap import SafeSwap, SwapIntent
from safeswap.solver import LocalEscrowSolver, Solver

ROOT = Path(__file__).resolve().parent
WEB = ROOT / "web"


# ---- module-level swap engines + history recorders ------------------------
# These live at module scope so they persist across requests for the lifetime
# of the process (the recorded history is per-process, in memory) and so tests
# can drive them directly without spinning up an HTTP server.
MARKET = SafeSwap()                                                       # healthy market
DEPEGGED = SafeSwap(prices={"USDC": 0.971, "USDT": 0.969, "DAI": 0.972})  # demo: stables off peg
ESCROW = LocalEscrowSolver()

# A Solver per engine so a recorded order's verdict matches the engine the swap
# actually ran on. process_all() runs the real orchestrator + escrow over each
# submitted intent — recorded history is the same safety pipeline the UI saw.
RECORDER = Solver(orchestrator=MARKET)            # healthy swaps
DEMO_RECORDER = Solver(orchestrator=DEPEGGED)     # the "unsafe" demo button


def process_swap(intent: SwapIntent, unsafe: bool = False) -> dict:
    """Plan + settle a swap on the matching engine, RECORD it into the matching
    module-level Solver (so GET /api/history can replay it), and return the swap
    response dict ({verdict, safe, quote, gates[], settlement, order_id}).

    Recording is best-effort: a failure to record never breaks the swap.
    """
    engine = DEPEGGED if unsafe else MARKET
    plan = engine.plan(intent)
    out = plan.to_dict()
    out["settlement"] = ESCROW.settle(plan).to_dict()
    try:
        rec = DEMO_RECORDER if unsafe else RECORDER
        oid = rec.submit(intent)
        rec.process_all()
        out["order_id"] = oid
    except Exception:
        pass
    return out


def recorded_history() -> list:
    """Every swap recorded this process, newest-first, as flat `tx` dicts.

    Orders carry no timestamp of their own, so we synthesize a stable monotonic
    ts from submission order (encoded in the order_id suffix), making history
    deterministic regardless of which recorder produced a row.
    """
    rows = list(RECORDER.list_statuses()) + list(DEMO_RECORDER.list_statuses())

    def seq(o):
        try:
            return int(str(o.get("order_id", "")).rsplit("-", 1)[-1])
        except (ValueError, IndexError):
            return 0

    rows.sort(key=seq)
    base = int(time.time() * 1000) - len(rows)
    out = []
    for i, o in enumerate(rows):
        tx = order_to_tx(o)
        tx["ts"] = base + i  # monotonic: later submission -> larger ts
        out.append(tx)
    out.reverse()  # newest-first
    return out


def order_to_tx(order: dict) -> dict:
    """Project a Solver order (order_id/status/intent/plan/settlement) into the
    flat `tx` shape the web client (txStore) consumes:
        {id, fromChain, fromToken, toChain, toToken, amountIn, amountOut,
         status, ts}.
    `status` is the order's lifecycle word: 'settled' | 'blocked' | 'queued'.
    """
    intent = order.get("intent") or {}
    plan = order.get("plan") or {}
    quote = plan.get("quote") or {}
    return {
        "id": order.get("order_id"),
        "fromChain": intent.get("from_chain"),
        "fromToken": intent.get("from_token"),
        "toChain": intent.get("to_chain"),
        "toToken": intent.get("to_token"),
        "amountIn": intent.get("amount"),
        "amountOut": quote.get("amount_out"),
        "status": order.get("status"),
        "ts": order.get("ts"),
    }


def make_handler():
    class Handler(SimpleHTTPRequestHandler):
        def _send_json(self, code, obj):
            body = json.dumps(obj).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _read_intent(self):
            n = int(self.headers.get("Content-Length", 0) or 0)
            d = json.loads(self.rfile.read(n) or b"{}")
            intent = SwapIntent(
                from_chain=d.get("from_chain", "Ethereum"),
                from_token=d.get("from_token", "ETH"),
                amount=float(d.get("amount", 0) or 0),
                to_chain=d.get("to_chain", "Base"),
                to_token=d.get("to_token", "USDC"),
                max_slippage_bps=int(d.get("max_slippage_bps", 50)),
            )
            return intent, d

        def do_GET(self):  # noqa: N802
            path = self.path.split("?")[0]
            if path == "/api/history":
                # Every swap processed this session, newest-first, as flat txs.
                self._send_json(200, {"history": recorded_history()})
                return
            # Anything else is a static file — defer to SimpleHTTPRequestHandler.
            super().do_GET()

        def do_POST(self):  # noqa: N802
            path = self.path.split("?")[0]
            try:
                if path == "/api/quote":
                    intent, _ = self._read_intent()
                    self._send_json(200, {"quote": MARKET.plan(intent).quote.to_dict()})
                elif path == "/api/swap":
                    intent, d = self._read_intent()
                    
                    # EIP-712 Validation
                    account = d.get("account")
                    signature = d.get("signature")
                    if account and signature:
                        deadline = d.get("deadline", 0)
                        if time.time() > float(deadline):
                            self._send_json(400, {"error": "Signature deadline has expired."})
                            return
                        
                        try:
                            from eth_account.messages import encode_typed_data
                            from eth_account import Account
                            
                            typed_data = {
                                "domain": {"name": "SafeSwap", "version": "1"},
                                "types": {
                                    "EIP712Domain": [
                                        {"name": "name", "type": "string"},
                                        {"name": "version", "type": "string"}
                                    ],
                                    "SwapIntent": [
                                        {"name": "fromChain", "type": "string"},
                                        {"name": "toChain", "type": "string"},
                                        {"name": "fromToken", "type": "string"},
                                        {"name": "toToken", "type": "string"},
                                        {"name": "amount", "type": "string"},
                                        {"name": "deadline", "type": "uint256"}
                                    ]
                                },
                                "primaryType": "SwapIntent",
                                "message": {
                                    "fromChain": d.get("from_chain"),
                                    "toChain": d.get("to_chain"),
                                    "fromToken": d.get("from_token"),
                                    "toToken": d.get("to_token"),
                                    "amount": str(d.get("amount")),
                                    "deadline": int(deadline)
                                }
                            }
                            msg = encode_typed_data(full_message=typed_data)
                            recovered = Account.recover_message(msg, signature=signature)
                            if recovered.lower() != account.lower():
                                self._send_json(401, {"error": "Invalid signature"})
                                return
                        except Exception as exc:
                            self._send_json(400, {"error": f"Signature error: {exc}"})
                            return

                    # process_swap plans, settles, AND records into the
                    # module-level Solver that backs GET /api/history.
                    out = process_swap(intent, unsafe=(d.get("demo") == "unsafe"))
                    self._send_json(200, out)
                else:
                    self._send_json(404, {"error": "not found"})
            except Exception as exc:  # never 500 a swap — report it
                self._send_json(400, {"error": str(exc)})

        def log_message(self, *args):
            pass  # quiet

    return partial(Handler, directory=str(WEB))
