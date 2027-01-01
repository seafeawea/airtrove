import asyncio
import sys

sys.path.insert(0, "/")
import relay


async def check():
    seen = set()

    async def handle(reader, writer):
        line = await reader.readline()
        if b"CONNECT test.invalid" in line:
            seen.add(writer.get_extra_info("sockname")[1])
        writer.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
        await writer.drain()
        await asyncio.sleep(1)
        writer.close()

    a = await asyncio.start_server(handle, "127.0.0.1", 18001)
    b = await asyncio.start_server(handle, "127.0.0.1", 18002)
    nodes = [
        (
            {
                "name": str(i) * 16,
                "type": "http",
                "server": "127.0.0.1",
                "port": 18000 + i,
            },
            str(i),
        )
        for i in [1, 2]
    ]
    await relay.install({"nodes": nodes, "updated": 1})
    for i in [1, 2]:
        _r, w = await asyncio.open_connection("127.0.0.1", 11000 + i)
        w.write(b"CONNECT test.invalid:443 HTTP/1.1\r\nHost: test.invalid:443\r\n\r\n")
        await w.drain()
        await asyncio.sleep(0.4)
        print("proxy", i, seen)
        assert seen == {18000 + i}
        seen.clear()
        w.close()
    await relay.stop()
    a.close()
    b.close()


asyncio.run(check())
