#!/usr/bin/env python3
"""Stub daemon for RUFU-1187 freeze/insurance tests.

Answers the three seams the deploy-window freeze really uses:
  GET  /api/settings   -> {"enginePaused": <live state>}   (or 503 code engine-starting)
  PUT  /api/settings   -> merges enginePaused, echoes the document (or 500 / 503)
  POST /api/messages   -> 201

Auth mirrors createAuthMiddleware: a bearer token must equal STUB_TOKEN or the answer is 401.
Every request is appended to STUB_LOG as one JSON line so the test derives every verdict from the
record of what was actually sent, never from the scripts' own stdout.

Bound to 127.0.0.1 on port 0 -- never 4040, which is the reserved production dashboard port.
"""
import json
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

STATE = {
    "enginePaused": os.environ.get("STUB_PAUSED", "false") == "true",
}
FAIL_PUT = os.environ.get("STUB_FAIL_PUT", "0") == "1"
FAIL_GET = os.environ.get("STUB_FAIL_GET", "0") == "1"
TOKEN = os.environ.get("STUB_TOKEN", "stub-token-ok")
LOG = os.environ["STUB_LOG"]
LOCK = threading.Lock()


def record(entry: dict) -> None:
    with LOCK:
        with open(LOG, "a", encoding="utf-8") as handle:
            handle.write(json.dumps(entry, sort_keys=True) + "\n")


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args) -> None:  # silence the default stderr chatter
        return

    def _body(self) -> dict:
        length = int(self.headers.get("content-length") or 0)
        raw = self.rfile.read(length).decode("utf-8") if length else ""
        try:
            return json.loads(raw) if raw else {}
        except Exception:
            return {"_unparsed": raw}

    def _send(self, code: int, payload: dict) -> None:
        blob = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(blob)))
        self.end_headers()
        self.wfile.write(blob)

    def _authed(self) -> bool:
        return self.headers.get("authorization", "") == f"Bearer {TOKEN}"

    def do_GET(self) -> None:  # noqa: N802
        path = self.path.split("?")[0]
        record({"method": "GET", "path": self.path, "auth_ok": self._authed()})
        if not self._authed():
            self._send(401, {"error": "Unauthorized", "message": "Valid bearer token required"})
            return
        if path == "/api/settings":
            if FAIL_GET:
                self._send(503, {"error": "engine not ready", "code": "engine-starting", "retryable": True})
                return
            self._send(200, {"enginePaused": STATE["enginePaused"]})
            return
        self._send(404, {"error": "not found"})

    def do_PUT(self) -> None:  # noqa: N802
        path = self.path.split("?")[0]
        body = self._body()
        record({"method": "PUT", "path": self.path, "body": body, "auth_ok": self._authed()})
        if not self._authed():
            self._send(401, {"error": "Unauthorized"})
            return
        if path == "/api/settings":
            if FAIL_PUT:
                self._send(500, {"error": "stub refuses the write"})
                return
            if "enginePaused" in body:
                STATE["enginePaused"] = bool(body["enginePaused"])
            self._send(200, {"enginePaused": STATE["enginePaused"]})
            return
        self._send(404, {"error": "not found"})

    def do_POST(self) -> None:  # noqa: N802
        path = self.path.split("?")[0]
        body = self._body()
        record({"method": "POST", "path": self.path, "body": body, "auth_ok": self._authed()})
        if not self._authed():
            self._send(401, {"error": "Unauthorized"})
            return
        if path == "/api/messages":
            content = body.get("content") or ""
            missing = [k for k in ("toId", "toType", "type", "content") if not body.get(k)]
            if missing:
                self._send(400, {"error": f"missing fields: {missing}"})
                return
            if not (1 <= len(content) <= 2000):
                self._send(400, {"error": "content is required and must be 1-2000 characters"})
                return
            self._send(201, {"id": "msg-stub-1", "contentLength": len(content)})
            return
        self._send(404, {"error": "not found"})


def main() -> int:
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    with open(os.environ["STUB_PORT_FILE"], "w", encoding="utf-8") as handle:
        handle.write(str(server.server_address[1]))
    server.serve_forever()
    return 0


if __name__ == "__main__":
    sys.exit(main())
