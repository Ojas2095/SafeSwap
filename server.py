#!/usr/bin/env python3
"""SafeSwap local server — serves web/ and runs the safety orchestrator behind /api.

POST /api/quote {intent}  -> {quote}
POST /api/swap  {intent, demo?} -> {verdict, safe, quote, gates[], settlement}
Pure stdlib. The gates run server-side, so the UI shows real orchestrator output.
"""
from __future__ import annotations

import json
from functools import partial
from http.server import SimpleHTTPRequestHandler
from pathlib import Path

from safeswap import SafeSwap, SwapIntent
from safeswap.solver import LocalEscrowSolver

ROOT = Path(__file__).resolve().parent
WEB = ROOT / "web"


def make_handler():
    market = SafeSwap()                                                   # healthy market
    depegged = SafeSwap(prices={"USDC": 0.971, "USDT": 0.969, "DAI": 0.972})  # demo: stables off peg
    solver = LocalEscrowSolver()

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

        def do_POST(self):  # noqa: N802
            path = self.path.split("?")[0]
            try:
                if path == "/api/quote":
                    intent, _ = self._read_intent()
                    self._send_json(200, {"quote": market.plan(intent).quote.to_dict()})
                elif path == "/api/swap":
                    intent, d = self._read_intent()
                    engine = depegged if d.get("demo") == "unsafe" else market
                    plan = engine.plan(intent)
                    out = plan.to_dict()
                    out["settlement"] = solver.settle(plan).to_dict()
                    self._send_json(200, out)
                else:
                    self._send_json(404, {"error": "not found"})
            except Exception as exc:  # never 500 a swap — report it
                self._send_json(400, {"error": str(exc)})

        def log_message(self, *args):
            pass  # quiet

    return partial(Handler, directory=str(WEB))
