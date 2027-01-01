import io
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import Mock, patch

import blocks
import relay


class BlockTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = directory.name
        self.cache = blocks.Cache(self.root, 3)
        self.key = "a" * 64

    def test_user_storage_object_and_version_isolation(self):
        claims = {"userId": "u", "storageId": "a", "objectKey": "k"}
        key = blocks.identity(claims, "host", '"v1"', 80)
        self.assertIsNotNone(key)
        for field in claims:
            self.assertNotEqual(key, blocks.identity({**claims, field: "new"}, "host", '"v1"', 80))
        self.assertNotEqual(key, blocks.identity(claims, "host", '"v2"', 80))
        for invalid in (None, 'W/"weak"', ''):
            self.assertIsNone(blocks.identity(claims, "host", invalid, 80))

    def test_ranges_and_cross_block_output(self):
        self.assertEqual(blocks.bounds("bytes=4-", 8), (4, 7))
        self.assertEqual(blocks.bounds("bytes=2-99", 8), (2, 7))
        self.assertEqual(blocks.bounds("bytes=-3", 8), (5, 7))
        self.assertEqual(blocks.bounds("bytes=-0", 8), (8, 7))
        self.assertEqual(blocks.bounds(None, 8), (0, 7))
        blob = bytes(range(253)) * 9000
        src = blocks.Source(self.cache, self.key, len(blob), "tag", lambda a,b,*_: blob[a:b+1])
        output = io.BytesIO()
        src.send(output, 344, len(blob)-9, src.block(0)[0])
        self.assertEqual(output.getvalue(), blob[344:-8])

    def test_eviction_and_reopen(self):
        def get(n):
            return self.cache.get(f"{self.key}-{n}", 1, lambda: bytes([n]))
        for n in range(3):
            get(n)
        self.assertEqual(get(0)[1], "memory")
        get(3)
        self.cache = blocks.Cache(self.root, 3)
        self.assertEqual(len(self.cache.disk), 3)
        self.assertEqual(get(0), (bytes([0]), "disk"))
        self.assertEqual(get(1)[1], "miss")

    def test_coalescing(self):
        gate = threading.Event()
        fetch = Mock(side_effect=lambda: (gate.wait(2), b"ok")[1])
        with ThreadPoolExecutor(max_workers=6) as pool:
            jobs = [pool.submit(self.cache.get, self.key+"-0", 2, fetch) for _ in range(6)]
            gate.set()
            self.assertTrue(all(job.result()[0] == b"ok" for job in jobs))
            fetch.assert_called_once()

    def test_no_partial_writes_or_disk_dependency(self):
        with self.assertRaises(OSError):
            self.cache.get("a", 2, lambda: b"x")
        self.assertFalse(self.cache.pending or self.cache.disk or self.cache.ram)
        with patch.object(blocks.shutil, "disk_usage", side_effect=OSError()):
            self.assertEqual(self.cache.get("a", 2, lambda: b"ok")[0], b"ok")
        self.assertFalse(self.cache.disk)

    def test_stale_or_wrong_range_never_accepted(self):
        for tag, cr in [('"new"', "bytes 0-3/8"), ('"v"', "bytes 4-7/8")]:
            response = Mock(status=206)
            response.getheader.side_effect = {"ETag": tag, "Content-Range": cr}.get
            with patch.object(relay, "request", return_value=(Mock(), response)):
                with self.assertRaises(ValueError):
                    relay.fetch_block(("tenant.sharepoint.com", "/x"), 0, 3, 8, '"v"')
                response.read.assert_not_called()
