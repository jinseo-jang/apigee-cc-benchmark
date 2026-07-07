#!/usr/bin/env python3
"""
mock-sse-server.py — loopback SSE mock for k6 client self-test (Task 2).

Listens on 127.0.0.1:9999. Every POST responds with a Claude-like SSE stream:

    message_start
    content_block_start
    content_block_delta  ×5  (one per CHUNK_DELAY seconds)
    content_block_stop
    message_delta            (with usage.output_tokens)
    message_stop

Total stream duration ≈ 1 s (5 chunks × 200 ms).
The k6 script detects message_stop → increments c_200_complete.

Usage:
    python3 mock-sse-server.py            # binds 127.0.0.1:9999
    kill $(lsof -ti:9999)                 # stop it
"""

import json
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from socketserver import ThreadingMixIn

# ── Stream parameters ──────────────────────────────────────────────────────────
CHUNKS = ["Load ", "tests ", "keep ", "systems ", "honest."]
CHUNK_DELAY = 0.20  # seconds between content_block_delta events


def _sse(event_type: str, data: dict) -> bytes:
    """Format a single SSE event (event: + data: + blank line)."""
    return f"event: {event_type}\ndata: {json.dumps(data)}\n\n".encode()


class SSEHandler(BaseHTTPRequestHandler):
    def do_POST(self):
        # Consume request body (headers already read by BaseHTTPRequestHandler)
        length = int(self.headers.get("Content-Length", 0))
        _ = self.rfile.read(length)

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "keep-alive")
        self.end_headers()

        try:
            self._stream()
        except (BrokenPipeError, ConnectionResetError):
            pass  # client disconnected early — normal under high load

    def _stream(self):
        w = self.wfile

        # 1. message_start — triggers TTFT measurement in k6 script
        w.write(_sse("message_start", {
            "type": "message_start",
            "message": {
                "id": "msg_mock0001",
                "type": "message",
                "role": "assistant",
                "model": "claude-haiku-4-5",
                "usage": {"input_tokens": 14, "output_tokens": 0},
            },
        }))
        w.flush()

        # 2. content_block_start
        w.write(_sse("content_block_start", {
            "type": "content_block_start",
            "index": 0,
            "content_block": {"type": "text", "text": ""},
        }))
        w.flush()

        # 3. content_block_delta × N  (with inter-chunk delay)
        for chunk in CHUNKS:
            time.sleep(CHUNK_DELAY)
            w.write(_sse("content_block_delta", {
                "type": "content_block_delta",
                "index": 0,
                "delta": {"type": "text_delta", "text": chunk},
            }))
            w.flush()

        # 4. content_block_stop
        w.write(_sse("content_block_stop", {
            "type": "content_block_stop",
            "index": 0,
        }))
        w.flush()

        # 5. message_delta — k6 reads usage.output_tokens for TPOT
        w.write(_sse("message_delta", {
            "type": "message_delta",
            "delta": {"stop_reason": "end_turn", "stop_sequence": None},
            "usage": {"output_tokens": len(CHUNKS)},
        }))
        w.flush()

        # 6. message_stop — k6 sets messageStopSeen=true, closes client
        w.write(_sse("message_stop", {"type": "message_stop"}))
        w.flush()

    def log_message(self, *_args):
        pass  # suppress per-request access log (too noisy at 40 rps)


class ThreadingHTTPServer(ThreadingMixIn, HTTPServer):
    """One thread per connection; daemon threads exit with the process."""
    allow_reuse_address = True
    daemon_threads = True


if __name__ == "__main__":
    srv = ThreadingHTTPServer(("127.0.0.1", 9999), SSEHandler)
    print("Mock SSE server listening on http://127.0.0.1:9999", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down.")
        srv.server_close()
