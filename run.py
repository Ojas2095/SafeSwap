#!/usr/bin/env python3
"""SafeSwap — one command to run the app locally.

    python3 run.py            # start the app + open the browser
    python3 run.py --no-open  # headless

Pure stdlib, Python 3.9+. Ctrl-C stops it cleanly.
"""
import argparse
import signal
import socket
import sys
import threading
import webbrowser
from http.server import ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))  # make `safeswap` importable when run from anywhere

from server import make_handler, WEB  # noqa: E402


def free_port(host: str, start: int) -> int:
    for port in range(start, start + 20):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            if s.connect_ex((host, port)) != 0:
                return port
    raise RuntimeError("no free port near %d" % start)


def main(argv):
    ap = argparse.ArgumentParser(description="Run SafeSwap locally.")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8787)
    ap.add_argument("--no-open", action="store_true")
    args = ap.parse_args(argv)

    if not WEB.is_dir():
        print("error: web/ not found next to run.py", file=sys.stderr)
        return 1

    port = free_port(args.host, args.port)
    url = "http://%s:%d/" % (args.host, port)
    httpd = ThreadingHTTPServer((args.host, port), make_handler())

    print("\n  \033[1mSafeSwap\033[0m  →  %s" % url)
    print("  serving   %s" % WEB)
    print("  gates run server-side via the safety orchestrator")
    print("  (Ctrl-C to stop)\n")

    stop = threading.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, lambda *_: stop.set())
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    if not args.no_open:
        webbrowser.open(url)
    stop.wait()
    httpd.shutdown()
    print("\n  stopped.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
