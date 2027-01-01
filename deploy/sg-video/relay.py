import base64
import http.client
import json
import queue
import re
import ssl
import threading
import time
from collections import OrderedDict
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


LOCK = threading.Lock()
LINKS = OrderedDict()
IDLE = []


def release(conn, response):
    # Only fully consumed HTTP responses are safe to reuse.
    if (response.isclosed() and response.length in (0, None)
            and not response.will_close and conn.sock is not None):
        with LOCK:
            if len(IDLE) < 12:
                IDLE.append((time.monotonic() + 20, conn))
                return
    conn.close()


def request(host, method, path, headers=None):
    conn = None
    with LOCK:
        while IDLE and IDLE[0][0] <= time.monotonic():
            IDLE.pop(0)[1].close()
        for i in reversed(range(len(IDLE))):
            if IDLE[i][1].host == host:
                conn = IDLE.pop(i)[1]
                break
    while True:
        reused = conn is not None
        if not reused:
            conn = http.client.HTTPSConnection(host, timeout=10 if host == WORKER else 20, context=TLS)
        try:
            if headers is None:
                conn.request(method, path)
            else:
                conn.request(method, path, headers=headers)
            return conn, conn.getresponse()
        except (OSError, http.client.HTTPException):
            conn.close()
            if not reused:
                raise
            conn = None


def location(ticket, refresh=False):
    with LOCK:
        if refresh:
            LINKS.pop(ticket, None)
        entry = LINKS.get(ticket)
        if entry and entry[0] > time.monotonic() and entry[1] > time.time():
            return entry[2]
    conn, response = request(WORKER, "GET", "/api/play-addresses/" + ticket + "?sgResolve=1")
    try:
        if response.status != 302:
            return None
        dest = target(response.getheader("Location", ""))
        response.read(8192)
    finally:
        release(conn, response)
    # Only the Worker authorizes tickets. The embedded expiry can only shorten caching.
    try:
        payload = base64.urlsafe_b64decode(ticket.split(".")[0] + "===")
        expiry = json.loads(payload)["exp"] / 1000
    except (ValueError, KeyError, TypeError, OverflowError):
        return dest
    with LOCK:
        LINKS[ticket] = (time.monotonic() + 60, expiry, dest)
        LINKS.move_to_end(ticket)
        if len(LINKS) > 128:
            LINKS.popitem(last=False)
    return dest


def stream(response, output):
    # Send the first bytes immediately. Read ahead only within this request.
    first = response.read1(65536)
    if not first:
        return
    output.write(first)
    if response.isclosed() or (response.length is not None and response.length <= 65536):
        while chunk := response.read1(65536):
            output.write(chunk)
        return
    chunks = queue.Queue(maxsize=32)
    stopped = threading.Event()
    errors = []

    def write():
        try:
            while True:
                chunk = chunks.get()
                if not chunk:
                    return
                output.write(chunk)
        except OSError as exc:
            errors.append(exc)
        finally:
            stopped.set()

    def enqueue(chunk):
        while not stopped.is_set():
            try:
                chunks.put(chunk, timeout=0.1)
                return
            except queue.Full:
                pass

    writer = threading.Thread(target=write, daemon=True)
    writer.start()
    try:
        while not stopped.is_set():
            chunk = response.read(65536)
            if not chunk:
                break
            enqueue(chunk)
    finally:
        enqueue(None)
        writer.join()
    if errors:
        raise errors[0]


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
            self.connection.settimeout(30)
            resolve_ms = drive_ms = 0.0
            for refresh in (False, True):
                before = time.monotonic()
                dest = location(match.group(1), refresh)
                resolved = time.monotonic()
                resolve_ms += (resolved - before) * 1000
                if not dest:
                    return self.send_error(403)
                host, path = dest
                conn, response = request(host, self.command, path, {"Range": part} if part else {})
                drive_ms += (time.monotonic() - resolved) * 1000
                if refresh or response.status not in (401, 403, 404, 410):
                    break
                conn.close()
                conn = None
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
            self.send_header("Server-Timing", f"sg_resolve;dur={resolve_ms:.1f}, sg_drive;dur={drive_ms:.1f}")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()
            started = True
            if self.command == "GET":
                stream(response, self.wfile)
            else:
                response.read()
            release(conn, response)
            conn = None
        except (OSError, ValueError, http.client.HTTPException):
            if not started:
                self.send_error(502)
        finally:
            if conn:
                conn.close()
            SLOTS.release()


if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", 18191), Video).serve_forever()
