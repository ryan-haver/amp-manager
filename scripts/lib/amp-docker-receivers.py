"""One-shot localhost receivers for an isolated AMP test. No relay or file serving."""
import json
import os
import socketserver
import sys
from pathlib import Path
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

COUNTS = {"event": 0, "file": 0, "mail": 0}
MARKER = b"AMP Docker test file\n"


class Receiver(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path not in ("/event", "/marker.txt"):
            self.send_error(404)
            return
        key = "event" if self.path == "/event" else "file"
        body = b"ok" if key == "event" else MARKER
        self.send_response(200)
        self.send_header("Content-Type", "text/plain")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
        COUNTS[key] += 1


class Mailbox(socketserver.StreamRequestHandler):
    timeout = 5

    def handle(self):
        self.wfile.write(b"220 localhost ESMTP\r\n")
        sender = recipient = False
        for _ in range(40):
            line = self.rfile.readline(2048).upper().strip()
            if not line:
                return
            command = line.split()[0]
            if command in (b"HELO", b"EHLO"):
                response = b"250 localhost"
            elif command == b"MAIL" and b"<AMP@EXAMPLE.INVALID>" in line:
                sender, recipient = True, False
                response = b"250 OK"
            elif command == b"RCPT" and sender and b"<PROBE@EXAMPLE.INVALID>" in line:
                recipient = True
                response = b"250 OK"
            elif command == b"DATA" and recipient:
                self.wfile.write(b"354 Send message\r\n")
                size = 0
                while size < 256 * 1024:
                    part = self.rfile.readline(8192)
                    if not part:
                        return
                    if part == b".\r\n":
                        break
                    size += len(part)
                else:
                    return
                if size > 0:
                    COUNTS["mail"] += 1
                sender = recipient = False
                response = b"250 OK"
            elif command == b"QUIT":
                self.wfile.write(b"221 Goodbye\r\n")
                return
            else:
                response = b"550 Local test only"
            self.wfile.write(response + b"\r\n")


class LocalServer(socketserver.TCPServer):
    allow_reuse_address = True

    def handle_error(self, request, client_address):
        pass


def catalog_stamp():
    root = Path("/home/amp/.ampdata/instances/ADS01/Plugins/ADSModule/DeploymentTemplates/CubeCoders-AMPTemplates-main")
    try:
        index = root / ".git" / "index"
        stat = index.stat()
        if index.resolve() == index and stat.st_size and any(root.glob("*.kvp")):
            return stat.st_mtime_ns // 1_000_000
    except OSError:
        pass
    return 0


def main():
    if os.getuid() != 1001 or not os.path.exists("/.dockerenv"):
        raise SystemExit(1)
    with HTTPServer(("127.0.0.1", 18080), Receiver) as http, LocalServer(("127.0.0.1", 18025), Mailbox) as smtp:
        for server in (http, smtp):
            threading.Thread(target=server.serve_forever, daemon=True).start()
        print("ready", flush=True)
        for line in sys.stdin:
            if line.strip() != "counts":
                return
            print(json.dumps({**COUNTS, "catalog": catalog_stamp()}), flush=True)


if __name__ == "__main__":
    main()
