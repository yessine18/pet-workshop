#!/usr/bin/env python3
"""Serve the workshop locally: python scripts/serve.py [--port 8420]

A plain `python -m http.server` is not enough on Windows: it takes MIME types
from the registry, which often mislabels .js so browsers refuse to run modules.
"""

import argparse
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


class Handler(SimpleHTTPRequestHandler):
    extensions_map = {
        **SimpleHTTPRequestHandler.extensions_map,
        ".js": "text/javascript",
        ".mjs": "text/javascript",
        ".css": "text/css",
        ".json": "application/json",
        ".webp": "image/webp",
    }

    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")  # always show fresh exports
        super().end_headers()

    def log_message(self, format, *args):
        if len(args) > 1 and str(args[1]) >= "400":
            super().log_message(format, *args)


def main():
    parser = argparse.ArgumentParser(description="Serve the pet workshop on this computer only.")
    parser.add_argument("--port", type=int, default=8420)
    parser.add_argument("--root", type=Path, default=ROOT, help="folder to serve (default: the workshop)")
    args = parser.parse_args()
    try:
        server = ThreadingHTTPServer(("127.0.0.1", args.port), partial(Handler, directory=str(args.root)))
    except OSError as exc:
        parser.exit(1, f"Cannot use port {args.port} ({exc}). Try --port {args.port + 1}\n")
    print(f"Sandbox: http://localhost:{args.port}/sandbox/   (Ctrl+C to stop)", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
