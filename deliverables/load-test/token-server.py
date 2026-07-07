#!/usr/bin/env python3
"""
GCP OAuth Token Refresh Server
Mints GCP OAuth access tokens on demand for load generators.
Binds only to 127.0.0.1 (localhost) for security.
"""

import argparse
import json
import subprocess
import sys
import threading
import time

_TOKEN_CACHE = {"token": None, "ts": 0.0}
_TOKEN_TTL = 300.0  # seconds
_TOKEN_LOCK = threading.Lock()
from http.server import BaseHTTPRequestHandler, HTTPServer
from socketserver import ThreadingMixIn
from urllib.parse import urlparse, parse_qs


class ThreadingHTTPServer(ThreadingMixIn, HTTPServer):
    daemon_threads = True

# Try to import google-auth library
try:
    import google.auth
    import google.auth.transport.requests
    HAS_GOOGLE_AUTH = True
except ImportError:
    HAS_GOOGLE_AUTH = False

def get_gcp_token():
    """
    Retrieves a GCP OAuth access token, cached for _TOKEN_TTL seconds.
    First tries using the google-auth library, then falls back to gcloud CLI.
    """
    now = time.time()
    with _TOKEN_LOCK:
        if _TOKEN_CACHE["token"] and (now - _TOKEN_CACHE["ts"]) < _TOKEN_TTL:
            return _TOKEN_CACHE["token"]
        token = _mint_gcp_token()
        _TOKEN_CACHE["token"] = token
        _TOKEN_CACHE["ts"] = now
        return token


def _mint_gcp_token():
    error_messages = []
    
    if HAS_GOOGLE_AUTH:
        try:
            credentials, _ = google.auth.default(
                scopes=['https://www.googleapis.com/auth/cloud-platform']
            )
            request = google.auth.transport.requests.Request()
            credentials.refresh(request)
            if credentials.token:
                return credentials.token
            else:
                error_messages.append("google-auth library refreshed but token is empty.")
        except Exception as e:
            error_messages.append(f"google-auth library failed: {e}")
            
    # Fallback to gcloud CLI
    try:
        result = subprocess.run(
            ['gcloud', 'auth', 'application-default', 'print-access-token'],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=True
        )
        token = result.stdout.strip()
        if token:
            return token
        else:
            error_messages.append("gcloud command succeeded but returned empty output.")
    except subprocess.CalledProcessError as e:
        error_messages.append(f"gcloud command failed: {e.stderr.strip()}")
    except Exception as e:
        error_messages.append(f"gcloud command execution failed: {e}")
        
    raise RuntimeError(f"Failed to retrieve GCP token. Errors: {'; '.join(error_messages)}")

class TokenHTTPRequestHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        parsed_url = urlparse(self.path)
        if parsed_url.path == '/token':
            try:
                token = get_gcp_token()
                
                # Parse query parameters
                query_params = parse_qs(parsed_url.query)
                fmt = query_params.get('format', ['text'])[0].lower()
                
                if fmt == 'json':
                    response_data = json.dumps({"access_token": token}).encode('utf-8')
                    content_type = 'application/json'
                else:
                    response_data = token.encode('utf-8')
                    content_type = 'text/plain'
                    
                self.send_response(200)
                self.send_header('Content-Type', content_type)
                self.send_header('Content-Length', str(len(response_data)))
                self.end_headers()
                self.wfile.write(response_data)
            except Exception as e:
                self.send_response(500)
                self.send_header('Content-Type', 'application/json')
                err_response = json.dumps({"error": str(e)}).encode('utf-8')
                self.send_header('Content-Length', str(len(err_response)))
                self.end_headers()
                self.wfile.write(err_response)
        elif parsed_url.path == '/health':
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            response_data = json.dumps({"status": "ok"}).encode('utf-8')
            self.send_header('Content-Length', str(len(response_data)))
            self.end_headers()
            self.wfile.write(response_data)
        else:
            self.send_response(404)
            self.send_header('Content-Type', 'application/json')
            response_data = json.dumps({"error": "Not Found"}).encode('utf-8')
            self.send_header('Content-Length', str(len(response_data)))
            self.end_headers()
            self.wfile.write(response_data)

def main():
    parser = argparse.ArgumentParser(description="GCP OAuth Token Refresh Server")
    parser.add_argument('--host', default='127.0.0.1', help="Host to bind to (default: 127.0.0.1)")
    parser.add_argument('--port', type=int, default=8080, help="Port to listen on (default: 8080)")
    args = parser.parse_args()
    
    # Enforce localhost binding for security
    if args.host not in ('127.0.0.1', 'localhost'):
        print("Error: For security reasons, this server must bind to 127.0.0.1 or localhost.", file=sys.stderr)
        sys.exit(1)
        
    server_address = (args.host, args.port)
    httpd = ThreadingHTTPServer(server_address, TokenHTTPRequestHandler)
    print(f"Starting token-server on http://{args.host}:{args.port}")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down token-server.")
        httpd.server_close()

if __name__ == '__main__':
    main()
