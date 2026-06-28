"""History endpoint contract (PART: HISTORY).

After a swap is processed, GET /api/history lists it. Two layers are covered:

  1. The module-level recorder logic directly (process_swap + recorded_history)
     — fast, no sockets.
  2. The HTTP Handler's actual route plumbing (do_POST /api/swap, do_GET
     /api/history) driven over fake rfile/wfile, plus a back-compat guard that
     /api/quote and the existing imports still work.

Run: PYTHONPATH=. python3 -m pytest tests/test_history_api.py -q
"""
import json
from io import BytesIO

import pytest

import server
from safeswap import SwapIntent
from safeswap.solver import Solver, LocalEscrowSolver


# ---- isolation: fresh recorders per test ----------------------------------
# The recorders are module-level (per-process) by design. Reset them before
# each test so order ids and listings are deterministic and tests don't bleed.
@pytest.fixture(autouse=True)
def fresh_recorders():
    server.RECORDER = Solver(orchestrator=server.MARKET)
    server.DEMO_RECORDER = Solver(orchestrator=server.DEPEGGED)
    yield


def intent(**kw):
    d = dict(
        from_chain="Ethereum", from_token="ETH", amount=1.0,
        to_chain="Base", to_token="USDC", max_slippage_bps=50,
    )
    d.update(kw)
    return SwapIntent(**d)


# ===========================================================================
# Layer 1 — recorder logic directly
# ===========================================================================

def test_history_starts_empty():
    assert server.recorded_history() == []


def test_swap_is_recorded_in_history():
    out = server.process_swap(intent(amount=2.0))
    assert out["verdict"] == "SAFE"
    hist = server.recorded_history()
    assert len(hist) == 1
    tx = hist[0]
    # the flat tx shape the web client consumes
    assert set(tx) == {
        "id", "fromChain", "fromToken", "toChain", "toToken",
        "amountIn", "amountOut", "status", "ts",
    }
    assert tx["fromChain"] == "Ethereum"
    assert tx["fromToken"] == "ETH"
    assert tx["toChain"] == "Base"
    assert tx["toToken"] == "USDC"
    assert tx["amountIn"] == 2.0
    assert tx["amountOut"] > 0
    assert tx["status"] == "settled"
    assert tx["id"] == out["order_id"]


def test_multiple_swaps_are_newest_first():
    server.process_swap(intent(amount=1.0))
    server.process_swap(intent(amount=2.0))
    server.process_swap(intent(amount=3.0))
    hist = server.recorded_history()
    assert len(hist) == 3
    # newest-first: last submitted (amount 3) is first
    amounts = [t["amountIn"] for t in hist]
    assert amounts == [3.0, 2.0, 1.0]
    # ts is strictly monotonic decreasing (newest has the largest ts)
    ts = [t["ts"] for t in hist]
    assert ts == sorted(ts, reverse=True)
    assert len(set(t["id"] for t in hist)) == 3  # unique ids


def test_unsafe_demo_swap_is_recorded_as_blocked():
    # The depegged demo: a USDC leg trips the depeg gate -> blocked, not settled.
    out = server.process_swap(intent(), unsafe=True)
    assert out["safe"] is False
    assert out["verdict"] == "BLOCKED"
    hist = server.recorded_history()
    assert len(hist) == 1
    assert hist[0]["status"] == "blocked"


def test_safe_and_unsafe_both_appear_in_history():
    server.process_swap(intent(amount=1.0))             # safe -> settled
    server.process_swap(intent(amount=5.0), unsafe=True)  # demo -> blocked
    hist = server.recorded_history()
    assert len(hist) == 2
    by_status = {t["status"] for t in hist}
    assert by_status == {"settled", "blocked"}


def test_history_is_json_serializable():
    server.process_swap(intent())
    server.process_swap(intent(amount=2.0), unsafe=True)
    json.dumps(server.recorded_history())  # must not raise


# ===========================================================================
# Layer 2 — HTTP Handler route plumbing (fake rfile/wfile, no socket)
# ===========================================================================

class _FakeRequest:
    """Minimal stand-in so we can construct the Handler without a real socket.
    Captures everything written to wfile for assertions.
    """

    def __init__(self, raw: bytes):
        self.rfile = BytesIO(raw)
        self.wfile = BytesIO()

    def makefile(self, *args, **kwargs):  # SimpleHTTPRequestHandler calls this
        return self.rfile

    def sendall(self, b):
        self.wfile.write(b)


def _make_handler_instance():
    """Build a Handler without running BaseHTTPRequestHandler.__init__ (which
    would try to parse a real request off the socket)."""
    HandlerPartial = server.make_handler()
    Handler = HandlerPartial.func  # unwrap functools.partial
    h = Handler.__new__(Handler)
    h.wfile = BytesIO()
    h.rfile = BytesIO()
    h.headers = {}
    h.path = "/"
    h.request_version = "HTTP/1.1"
    # send_response writes a status line + a couple of default headers; give it
    # the attributes those code paths read.
    h.requestline = ""
    h.client_address = ("127.0.0.1", 0)

    def _noop_log(*a, **k):
        pass

    h.log_message = _noop_log
    h.log_request = _noop_log
    return h


def _parse_response(wfile_bytes: bytes):
    """Split the HTTP response the handler wrote into (status, json-body)."""
    head, _, body = wfile_bytes.partition(b"\r\n\r\n")
    status_line = head.split(b"\r\n", 1)[0].decode()
    code = int(status_line.split()[1])
    return code, json.loads(body.decode() or "{}")


def _post(h, path, payload):
    raw = json.dumps(payload).encode()
    h.path = path
    h.headers = {"Content-Length": str(len(raw))}
    h.rfile = BytesIO(raw)
    h.wfile = BytesIO()
    h.do_POST()
    return _parse_response(h.wfile.getvalue())


def _get(h, path):
    h.path = path
    h.wfile = BytesIO()
    h.do_GET()
    return _parse_response(h.wfile.getvalue())


def test_handler_swap_then_history_lists_it():
    h = _make_handler_instance()
    code, body = _post(h, "/api/swap", {
        "from_chain": "Ethereum", "from_token": "ETH", "amount": 1.5,
        "to_chain": "Base", "to_token": "USDC", "max_slippage_bps": 50,
    })
    assert code == 200
    assert body["verdict"] == "SAFE"
    assert "order_id" in body

    code, hbody = _get(h, "/api/history")
    assert code == 200
    assert "history" in hbody
    hist = hbody["history"]
    assert len(hist) == 1
    assert hist[0]["amountIn"] == 1.5
    assert hist[0]["status"] == "settled"
    assert hist[0]["id"] == body["order_id"]


def test_handler_history_empty_before_any_swap():
    h = _make_handler_instance()
    code, hbody = _get(h, "/api/history")
    assert code == 200
    assert hbody == {"history": []}


def test_handler_quote_still_works_backcompat():
    # Existing endpoint must be intact.
    h = _make_handler_instance()
    code, body = _post(h, "/api/quote", {
        "from_chain": "Ethereum", "from_token": "ETH", "amount": 2.0,
        "to_chain": "Base", "to_token": "USDC",
    })
    assert code == 200
    assert "quote" in body
    assert body["quote"]["amount_out"] > 0


def test_quote_does_not_record_history():
    # Quoting is read-only — it must not show up in history.
    h = _make_handler_instance()
    _post(h, "/api/quote", {"from_token": "ETH", "to_token": "USDC", "amount": 1.0})
    assert server.recorded_history() == []


def test_backcompat_imports_intact():
    # server.py must keep these importable (other modules / run.py rely on them).
    assert callable(server.make_handler)
    assert isinstance(server.ESCROW, LocalEscrowSolver)
    assert server.WEB.name == "web"
