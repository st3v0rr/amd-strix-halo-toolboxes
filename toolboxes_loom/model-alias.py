"""Accept any model name, as llama-server does.

Loom routes a request by its "model" field and refuses every name but the one
it serves; llama-server ignores the field. Clients set up for llama-server
often send a fixed name (or the file path llama-server reports), so between
Caddy and loom-serve this rewrites the field of chat and completion requests to
the served name and passes everything else through untouched, streaming the
response back as it comes.

Listens on 127.0.0.1 only; Caddy has already checked the key and capped the
body. Standard library only.

usage: model-alias.py LISTEN_PORT UPSTREAM_PORT MODEL_NAME
"""

import http.client
import json
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

LISTEN, UPSTREAM, NAME = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3]
# Headers that describe this hop, not the message.
HOP = {"connection", "keep-alive", "transfer-encoding", "content-length", "host", "te", "trailer", "upgrade"}


def read_body(handler):
    if "chunked" in handler.headers.get("Transfer-Encoding", "").lower():
        parts = []
        while True:
            size = int(handler.rfile.readline().split(b";")[0].strip() or b"0", 16)
            if size == 0:
                handler.rfile.readline()
                return b"".join(parts)
            parts.append(handler.rfile.read(size))
            handler.rfile.readline()
    return handler.rfile.read(int(handler.headers.get("Content-Length") or 0))


def renamed(body):
    try:
        doc = json.loads(body)
    except ValueError:
        return body  # not JSON: Loom answers it with its own error
    if not isinstance(doc, dict) or doc.get("model") == NAME:
        return body
    doc["model"] = NAME
    return json.dumps(doc, ensure_ascii=False).encode()


class Handler(BaseHTTPRequestHandler):
    # HTTP/1.0 towards Caddy: the response ends when the connection closes, so
    # a streamed answer needs no re-chunking here.
    protocol_version = "HTTP/1.0"

    def do_POST(self):
        body = read_body(self)
        if self.path in ("/v1/chat/completions", "/v1/completions"):
            body = renamed(body)
        headers = {k: v for k, v in self.headers.items() if k.lower() not in HOP}
        headers["Content-Length"] = str(len(body))
        upstream = http.client.HTTPConnection("127.0.0.1", UPSTREAM, timeout=3600)
        try:
            upstream.request("POST", self.path, body=body, headers=headers)
            resp = upstream.getresponse()
            self.send_response(resp.status, resp.reason)
            for key, value in resp.getheaders():
                if key.lower() not in HOP:
                    self.send_header(key, value)
            self.end_headers()
            while chunk := resp.read1(65536):
                self.wfile.write(chunk)
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass  # the client went away; nothing left to tell it
        finally:
            upstream.close()

    def log_message(self, *args):
        pass  # requests carry user content; nothing of it goes to the log


server = ThreadingHTTPServer(("127.0.0.1", LISTEN), Handler)
server.daemon_threads = True
server.serve_forever()
