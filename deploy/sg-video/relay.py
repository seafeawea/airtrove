import http.client
import re
import ssl
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

WORKER = "airtrove.xzszqgjs.workers.dev"
TLS = ssl.create_default_context()
SLOTS = threading.BoundedSemaphore(12)
TICKET = re.compile(r"/sg-video/([a-zA-Z0-9_-]{1,12000}\.[a-zA-Z0-9_-]{43})")
RANGE = re.compile(r"bytes=(?:\d{1,20}-\d{0,20}|-\d{1,20})")


def target(url):
    parsed = urlsplit(url)
    host = parsed.hostname or ""
    if (
        parsed.scheme != "https"
        or parsed.username is not None
        or parsed.port not in (None, 443)
        or not re.fullmatch(r"[a-z0-9.-]+\.(sharepoint\.com|sharepoint\.cn|1drv\.com)", host)
    ):
        raise ValueError("Unexpected storage origin")
    return host, parsed.path + ("?" + parsed.query if parsed.query else "")


def location(ticket):
    conn = http.client.HTTPSConnection(WORKER, timeout=10, context=TLS)
    try:
        conn.request("GET", "/api/play-addresses/" + ticket + "?sgResolve=1")
        response = conn.getresponse()
        if response.status != 302:
            return None
        return target(response.getheader("Location", ""))
    finally:
        conn.close()


class Video(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        match = TICKET.fullmatch(self.path)
        if not match:
            return self.send_error(404)
        part = self.headers.get("Range")
        if part and not RANGE.fullmatch(part):
            return self.send_error(416)
        if not SLOTS.acquire(False):
            return self.send_error(503)
        started = False
        conn = None
        try:
            dest = location(match.group(1))
            if not dest:
                return self.send_error(403)
            host, path = dest
            conn = http.client.HTTPSConnection(host, timeout=20, context=TLS)
            conn.request(self.command, path, headers={"Range": part} if part else {})
            response = conn.getresponse()
            if response.status not in (200, 206) or (part and response.status != 206):
                return self.send_error(416 if response.status == 416 else 502)
            self.send_response(response.status)
            for key in ("Content-Length", "Content-Range", "Accept-Ranges", "Last-Modified", "ETag"):
                value = response.getheader(key)
                if value:
                    self.send_header(key, value)
            mime = response.getheader("Content-Type", "").split(";")[0]
            self.send_header("Content-Type", mime if re.fullmatch(r"video/[\w.+-]+", mime) else "application/octet-stream")
            self.send_header("Cache-Control", "private, no-store")
            self.send_header("Content-Security-Policy", "default-src 'none'; sandbox")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("X-Airtrove-Video", "sg-vps")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()
            started = True
            if self.command == "GET":
                while chunk := response.read1(131072):
                    self.wfile.write(chunk)
        except (OSError, ValueError, http.client.HTTPException):
            if not started:
                self.send_error(502)
        finally:
            if conn:
                conn.close()
            SLOTS.release()


if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", 18191), Video).serve_forever()
