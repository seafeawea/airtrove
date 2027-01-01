import asyncio
import hashlib
import ipaddress
import json
import os
import re
import secrets
import socket
import time
from pathlib import Path
from urllib.parse import urlsplit

import aiohttp
import yaml
from yarl import URL

os.umask(0o077)
ROOT = Path("/data")
KEY = ROOT / "pair"
STATE = ROOT / "subscription"
if not KEY.exists():
    KEY.write_text(secrets.token_hex(32))
(ROOT / "code").write_text(
    hashlib.sha256(("Bearer " + KEY.read_text()).encode()).hexdigest() + "\n"
)
SITE = os.environ["SITE"].rstrip("/")
if not SITE.startswith("https://"):
    raise ValueError("HTTPS required")
BASE = "http://127.0.0.1:9000"
PROBE = "https://www.microsoft.com/favicon.ico"
LIMIT = 128
lock = asyncio.Lock()
ports = {}
status = {"lines": [], "updated": 0, "error": False}
process = None
jobs = {}
credits = {}


def save(path, data):
    temp = path.with_suffix(".new")
    temp.write_text(json.dumps(data))
    temp.replace(path)


async def public_host(host):
    answers = await asyncio.get_running_loop().getaddrinfo(
        host, 443, type=socket.SOCK_STREAM
    )
    ips = [ipaddress.ip_address(x[4][0]) for x in answers]
    if not ips or any(not ip.is_global or ip.is_multicast for ip in ips):
        raise ValueError("public host required")
    return str(ips[0])


async def download(url):
    u = URL(url)
    if u.scheme != "https" or not u.host or u.user or u.password or u.fragment:
        raise ValueError("invalid subscription")
    ip = await public_host(u.host)
    async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=15)) as client:
        async with client.get(
            u.with_host(ip),
            server_hostname=u.host,
            headers={"Host": u.raw_authority, "User-Agent": "clash.meta/1.19.36"},
            allow_redirects=False,
        ) as r:
            if r.status != 200:
                raise ValueError("subscription unavailable")
            body = bytearray()
            async for chunk in r.content.iter_chunked(65536):
                body.extend(chunk)
                if len(body) > 2097152:
                    raise ValueError("subscription too large")
    if any(
        isinstance(t, yaml.tokens.AliasToken)
        for t in yaml.scan(bytes(body), Loader=yaml.CSafeLoader)
    ):
        raise ValueError("aliases unsupported")
    return yaml.load(bytes(body), Loader=yaml.CSafeLoader)["proxies"]


FIELDS = set(
    [
        "type",
        "server",
        "port",
        "cipher",
        "password",
        "uuid",
        "alterId",
        "udp",
        "tls",
        "servername",
        "sni",
        "skip-cert-verify",
        "client-fingerprint",
        "fingerprint",
        "alpn",
        "network",
        "flow",
        "reality-opts",
        "ws-opts",
        "grpc-opts",
        "h2-opts",
        "http-opts",
        "plugin",
        "plugin-opts",
        "username",
        "obfs",
        "obfs-password",
        "up",
        "down",
        "auth",
        "auth-str",
        "token",
        "udp-relay-mode",
        "congestion-controller",
        "packet-encoding",
    ]
)


async def clean_node(node):
    if not isinstance(node, dict) or node.get("type") not in (
        "ss",
        "vmess",
        "vless",
        "trojan",
        "hysteria2",
        "tuic",
        "socks5",
        "http",
    ):
        return
    if node.get("plugin") not in (None, "obfs", "v2ray-plugin"):
        return
    item = {k: v for k, v in node.items() if k in FIELDS}
    host = item["server"]
    if not isinstance(host, str) or not re.fullmatch(r"[a-zA-Z0-9.:-]{1,253}", host):
        return
    item["port"] = int(item["port"])
    if not 0 < item["port"] < 65536:
        return
    ip = await public_host(host)
    if ip != host:
        if item.get("tls") or item["type"] in ("trojan", "hysteria2", "tuic"):
            item.setdefault(
                "servername" if item["type"] in ("vmess", "vless") else "sni", host
            )
        if item.get("network") == "ws":
            item.setdefault("ws-opts", {}).setdefault("headers", {}).setdefault(
                "Host", host
            )
        item["server"] = ip
    label = str(node["name"]).strip()[:80]
    if not label or "://" in label or re.search(r"[\x00-\x1f]", label):
        return
    item["name"] = hashlib.sha256(label.encode()).hexdigest()[:16]
    return (item, label)


async def prepare(nodes):
    results = await asyncio.gather(
        *(clean_node(n) for n in nodes[:LIMIT]), return_exceptions=True
    )
    unique = {r[0]["name"]: list(r) for r in results if isinstance(r, tuple)}
    if not unique:
        raise ValueError("no supported nodes")
    return list(unique.values())


def config(nodes):
    routes = {n["name"]: 11001 + i for i, (n, _) in enumerate(nodes)}
    routes["auto"] = 11000
    return dict(
        mode="rule",
        ipv6=False,
        proxies=[n for n, _ in nodes],
        rules=["MATCH,REJECT"],
        listeners=[
            {
                "name": "listen-" + k,
                "type": "http",
                "listen": "127.0.0.1",
                "port": p,
                "proxy": k,
            }
            for k, p in routes.items()
        ],
        **{
            "external-controller": "127.0.0.1:9000",
            "log-level": "silent",
            "proxy-groups": [
                {
                    "name": "auto",
                    "type": "url-test",
                    "proxies": [n["name"] for n, _ in nodes],
                    "url": PROBE,
                    "interval": 600,
                    "tolerance": 50,
                }
            ],
        },
    ), routes


async def stop():
    global process
    if process and process.returncode is None:
        process.terminate()
        try:
            await asyncio.wait_for(process.wait(), 4)
        except TimeoutError:
            process.kill()
            await process.wait()
    process = None
    ports.clear()


async def install(record):
    global process
    cfg, routes = config(record["nodes"])
    save(ROOT / "core.json", cfg)
    args = ["mihomo", "-d", "/data", "-f", "/data/core.json"]
    muted = {"stdout": asyncio.subprocess.DEVNULL, "stderr": asyncio.subprocess.DEVNULL}
    check = await asyncio.create_subprocess_exec(*args, "-t", **muted)
    if await check.wait():
        raise ValueError("invalid nodes")
    await stop()
    process = await asyncio.create_subprocess_exec(*args, **muted)
    for _ in range(50):
        await asyncio.sleep(0.1)
        if process.returncode is not None:
            break
        try:
            _, writer = await asyncio.open_connection("127.0.0.1", 11000)
            writer.close()
            await writer.wait_closed()
            ports.update(routes)
            status.update(
                lines=[
                    {"id": n["name"], "name": label, "delay": None}
                    for n, label in record["nodes"]
                ],
                updated=record["updated"],
                error=False,
            )
            return
        except OSError:
            pass
    raise ValueError("core startup failed")


async def measure(client):
    async def one(line):
        try:
            async with client.get(
                BASE + "/proxies/" + line["id"] + "/delay",
                params={"url": PROBE, "timeout": 4000},
                timeout=aiohttp.ClientTimeout(total=6),
            ) as r:
                delay = (await r.json())["delay"]
                line["delay"] = delay or 0
        except Exception:
            line["delay"] = 0

    sem = asyncio.Semaphore(24)

    async def limited(line):
        async with sem:
            await one(line)

    await asyncio.gather(*(limited(line) for line in status["lines"]))


async def manage(client, msg):
    action = msg["action"]
    async with lock:
        if action == "clear":
            await stop()
            for p in [STATE, ROOT / "core.json", ROOT / "cache.db"]:
                p.unlink(missing_ok=True)
            status.update(lines=[], updated=0, error=False)
        elif action == "test":
            await measure(client)
        elif action in ("subscribe", "refresh"):
            url = (
                msg["url"]
                if action == "subscribe"
                else json.loads(STATE.read_text())["url"]
            )
            nodes = await prepare(await download(url))
            record = {"url": url, "nodes": nodes, "updated": int(time.time())}
            try:
                if (
                    process
                    and process.returncode is None
                    and STATE.exists()
                    and json.loads(STATE.read_text())["nodes"] == nodes
                ):
                    status.update(updated=record["updated"], error=False)
                else:
                    await install(record)
            except Exception:
                if STATE.exists():
                    await install(json.loads(STATE.read_text()))
                raise
            save(STATE, record)
        else:
            raise ValueError("unknown command")


async def play(client, ws, msg):
    ident = msg["id"]
    uri = urlsplit(msg["url"])
    if (
        uri.scheme != "https"
        or uri.port not in (None, 443)
        or uri.username
        or not uri.hostname.endswith((".sharepoint.com", ".sharepoint.cn", ".1drv.com"))
    ):
        raise ValueError("unsupported origin")
    proxy = "http://127.0.0.1:" + str(ports[msg["line"]])
    headers = {"Accept-Encoding": "identity"}
    if msg.get("range"):
        if not re.fullmatch(r"bytes=(?:[0-9]+-[0-9]*|-[0-9]+)", msg["range"]):
            raise ValueError("invalid range")
        headers["Range"] = msg["range"]
    async with client.get(
        URL(msg["url"], encoded=True),
        proxy=proxy,
        headers=headers,
        allow_redirects=False,
        timeout=aiohttp.ClientTimeout(total=None, connect=8, sock_read=30),
    ) as r:
        if (
            r.status != (206 if msg.get("range") else 200)
            or r.headers.get("Content-Encoding", "identity") != "identity"
        ):
            raise ValueError("origin unavailable")
        meta = {
            k: r.headers[k]
            for k in [
                "content-type",
                "content-length",
                "content-range",
                "accept-ranges",
            ]
            if k in r.headers
        }
        await ws.send_json({"id": ident, "headers": meta, "code": r.status})
        credit = credits[ident] = asyncio.Semaphore(12)
        while True:
            await asyncio.wait_for(credit.acquire(), 55)
            try:
                chunk = await r.content.readexactly(196608)
            except asyncio.IncompleteReadError as e:
                if e.partial:
                    await ws.send_bytes(ident.encode() + e.partial)
                break
            await ws.send_bytes(ident.encode() + chunk)
        await ws.send_json({"id": ident, "done": True})


async def run(client, ws, msg):
    ident = msg["id"]
    try:
        if msg["action"] == "play":
            await play(client, ws, msg)
        else:
            await asyncio.wait_for(manage(client, msg), 44)
            await ws.send_json({"id": ident, "status": status})
    except Exception:
        result = {"id": ident, "error": True}
        if msg["action"] != "play":
            status["error"] = True
            result["status"] = status
        if not ws.closed:
            await ws.send_json(result)
    finally:
        jobs.pop(ident, None)
        credits.pop(ident, None)


async def maintain(client, ws):
    while True:
        if (
            not jobs
            and not lock.locked()
            and STATE.exists()
            and (
                not process
                or process.returncode is not None
                or time.time() - status["updated"] > 21600
            )
        ):
            try:
                if not process or process.returncode is not None:
                    await install(json.loads(STATE.read_text()))
                else:
                    await manage(client, {"action": "refresh"})
            except Exception:
                status["error"] = True
            await ws.send_json({"status": status})
        await asyncio.sleep(300)


async def main():
    if STATE.exists():
        try:
            await install(json.loads(STATE.read_text()))
        except Exception:
            status["error"] = True
    async with aiohttp.ClientSession(
        cookie_jar=aiohttp.DummyCookieJar(), auto_decompress=False
    ) as client:
        while True:
            try:
                async with client.ws_connect(
                    SITE + "/api/stream-relay/connect",
                    headers={"Authorization": "Bearer " + KEY.read_text()},
                    heartbeat=25,
                ) as ws:
                    print("relay connected")
                    await ws.send_json({"status": status})
                    task = asyncio.create_task(maintain(client, ws))
                    try:
                        async for data in ws:
                            msg = data.json()
                            ident = msg["id"]
                            if msg["action"] == "credit":
                                if ident in credits:
                                    credits[ident].release()
                            elif msg["action"] == "cancel":
                                if ident in jobs:
                                    jobs[ident].cancel()
                            elif len(jobs) < 12:
                                jobs[ident] = asyncio.create_task(run(client, ws, msg))
                    finally:
                        task.cancel()
                        for pending in list(jobs.values()):
                            pending.cancel()
                        await asyncio.gather(
                            task, *jobs.values(), return_exceptions=True
                        )
            except Exception as exc:
                print(
                    "waiting for site", type(exc).__name__, getattr(exc, "status", "")
                )
            await asyncio.sleep(10)


if __name__ == "__main__":
    asyncio.run(main())
