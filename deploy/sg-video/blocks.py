"""Private, versioned OneDrive range cache. No tickets or URLs on disk."""
import hashlib
import json
import os
import re
import shutil
import struct
import threading
import time
from collections import OrderedDict
from concurrent.futures import Future, ThreadPoolExecutor, TimeoutError as FutureTimeout
from pathlib import Path

BLOCK = 1024 * 1024
LIMIT = 3072
RESERVE = 1024 ** 3
INDEX_MAX = 8 * BLOCK
POOL = ThreadPoolExecutor(max_workers=5, thread_name_prefix="range")
BACKGROUND = threading.BoundedSemaphore(2)
WARM = threading.Lock()


def bounds(part, size):
    if not part:
        return 0, size - 1
    left, right = part[6:].split("-")
    if not left:
        return max(0, size - int(right)), size - 1
    return int(left), min(int(right) if right else size - 1, size - 1)


def identity(claims, host, tag, size):
    # Called only AFTER Worker authorization and a successful storage HEAD.
    fields = [claims.get(k) for k in ("userId", "storageId", "objectKey")]
    if not all(isinstance(x, str) and x for x in fields):
        return None
    if not tag or not re.fullmatch(r'"[^"\r\n]+"', tag) or size <= 0:
        return None
    return hashlib.sha256(json.dumps([*fields, host, tag, size]).encode()).hexdigest()


class Cache:
    def __init__(self, directory, limit=LIMIT):
        self.root = Path(directory)
        self.limit = limit
        self.lock = threading.Lock()
        self.pending = {}
        self.ram = OrderedDict()
        self.disk = OrderedDict()
        files = []
        for f in self.root.iterdir():
            if re.fullmatch(r"[0-9a-f]{64}-\d+\.tmp", f.name):
                f.unlink(missing_ok=True)
            elif re.fullmatch(r"[0-9a-f]{64}-\d+", f.name):
                files.append(f)
        for f in sorted(files, key=lambda p: p.stat().st_mtime):
            self.disk[f.name] = None
        while len(self.disk) > limit:
            self.evict()

    def evict(self):
        key = next(iter(self.disk))
        (self.root / key).unlink(missing_ok=True)
        self.disk.pop(key)

    def remember(self, key, data):
        self.ram[key] = data
        self.ram.move_to_end(key)
        while len(self.ram) > min(16, self.limit):
            self.ram.popitem(last=False)

    def store(self, key, data):
        # Bound the disk by block count even for many short final blocks.
        tmp = self.root / (key + ".tmp")
        try:
            with self.lock:
                self.remember(key, data)
                if shutil.disk_usage(self.root).free < RESERVE + BLOCK:
                    return
                while len(self.disk) >= self.limit:
                    self.evict()
            tmp.write_bytes(data)
            with self.lock:
                while len(self.disk) >= self.limit:
                    self.evict()
                os.replace(tmp, self.root / key)
                self.disk[key] = None
        except OSError:
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                pass

    def get(self, key, length, fetch):
        with self.lock:
            if key in self.ram:
                self.ram.move_to_end(key)
                if key in self.disk:
                    self.disk.move_to_end(key)
                return self.ram[key], "memory"
            if key in self.disk:
                try:
                    data = (self.root / key).read_bytes()
                    if len(data) == length:
                        self.disk.move_to_end(key)
                        self.remember(key, data)
                        return data, "disk"
                except OSError:
                    pass
                self.disk.pop(key, None)
            waiting = self.pending.get(key)
            if not waiting:
                future = self.pending[key] = Future()
        if waiting:
            try:
                return waiting.result(timeout=25), "joined"
            except FutureTimeout as exc:
                raise OSError("range wait timeout") from exc
        try:
            data = fetch()
            if len(data) != length:
                raise OSError("short range")
            self.store(key, data)
            future.set_result(data)
            return data, "miss"
        except Exception as exc:
            future.set_exception(exc)
            raise
        finally:
            with self.lock:
                self.pending.pop(key, None)


def boxes(data):
    offset = 0
    while offset + 8 <= len(data):
        size, kind = struct.unpack_from(">I4s", data, offset)
        if size < 8 or size > len(data) - offset:
            break
        yield kind, data[offset + 8:offset + size]
        offset += size


def child(data, kind):
    return next(value for name, value in boxes(data) if name == kind)


def uint(data, offset):
    return struct.unpack_from(">I", data, offset)[0]


def resume_offset(moov, seconds):
    """Estimate the preceding sync sample's chunk. Never used to serve a byte range."""
    tracks = (child(track, b"mdia") for name, track in boxes(moov) if name == b"trak")
    video = next(track for track in tracks if child(track, b"hdlr")[8:12] == b"vide")
    mdhd = child(video, b"mdhd")
    ticks = seconds * uint(mdhd, 20 if mdhd[0] else 12)
    table = child(child(video, b"minf"), b"stbl")
    sample = 1
    for count, delta in struct.iter_unpack(">II", child(table, b"stts")[8:]):
        if ticks < count * delta:
            sample += ticks // delta
            break
        ticks -= count * delta
        sample += count
    else:
        return None
    sync = next((v for k, v in boxes(table) if k == b"stss"), None)
    if sync is not None:
        low, high = 0, uint(sync, 4)
        while low < high:
            mid = (low + high) // 2
            if uint(sync, 8 + mid * 4) <= sample:
                low = mid + 1
            else:
                high = mid
        if low:
            sample = uint(sync, 8 + (low - 1) * 4)
    kind, offsets = next((k, v) for k, v in boxes(table) if k in (b"stco", b"co64"))
    mapping = child(table, b"stsc")
    for i, (first, per, _) in enumerate(struct.iter_unpack(">III", mapping[8:])):
        end = uint(mapping, 20 + i * 12) if i + 1 < uint(mapping, 4) else uint(offsets, 4) + 1
        if per and sample <= (end - first) * per:
            chunk = first - 1 + (sample - 1) // per
            if kind == b"co64":
                return struct.unpack_from(">Q", offsets, 8 + chunk * 8)[0]
            return uint(offsets, 8 + chunk * 4)
        sample -= (end - first) * per
    return None

class Source:
    def __init__(self, cache, key, size, tag, fetch):
        self.cache, self.key, self.size, self.tag, self.fetch = cache, key, size, tag, fetch

    def block(self, index):
        lo = index * BLOCK
        hi = min(lo + BLOCK, self.size) - 1
        if not 0 <= lo <= hi:
            raise ValueError("invalid block")
        return self.cache.get(f"{self.key}-{index}", hi - lo + 1,
                              lambda: self.fetch(lo, hi, self.size, self.tag))

    def warm(self, seconds):
        if not WARM.acquire(False):
            return
        def run():
            try:
                data = bytearray(self.block(0)[0])
                pos = 0
                while pos + 8 <= len(data):
                    length, kind = struct.unpack_from(">I4s", data, pos)
                    if length < 8 or pos + length > min(self.size, INDEX_MAX):
                        return
                    if kind == b"moov":
                        while len(data) < pos + length:
                            data.extend(self.block(len(data) // BLOCK)[0])
                        if seconds:
                            start = resume_offset(memoryview(data)[pos + 8:pos + length], seconds)
                            if start and start < self.size:
                                for index in (start // BLOCK, start // BLOCK + 1):
                                    if index * BLOCK < self.size:
                                        self.block(index)
                        return
                    pos += length
            except (ValueError, OSError, IndexError, StopIteration, struct.error):
                pass  # Unsupported indexes never affect the actual requested bytes.
            finally:
                WARM.release()
        POOL.submit(run)

    def send(self, output, start, end, first):
        # Track only positions, never hold an entire read-ahead window in memory.
        stop = threading.Event()
        ready = threading.Condition()
        index, last = start // BLOCK, end // BLOCK
        frontier = min(last, index + 1)

        def ahead(cursor):
            try:
                while cursor <= last:
                    with ready:
                        ready.wait_for(lambda: stop.is_set() or cursor <= frontier)
                        if stop.is_set():
                            break
                    self.block(cursor)
                    cursor += stride
            finally:
                BACKGROUND.release()

        stride = 0
        while stride < min(2, last - index) and BACKGROUND.acquire(False):
            stride += 1
        for offset in range(stride):
            POOL.submit(ahead, index + offset + 1)
        try:
            data = first
            ahead_count = 2
            while True:
                base = index * BLOCK
                before = time.monotonic()
                output.write(memoryview(data)[max(0, start - base):end - base + 1])
                if index == last:
                    break
                index += 1
                elapsed = time.monotonic() - before
                if index - start // BLOCK >= 2:
                    ahead_count = min(16, ahead_count * 2) if elapsed < 1 else max(2, ahead_count // 2)
                with ready:
                    frontier = min(last, index + ahead_count)
                    ready.notify()
                data, _ = self.block(index)
        finally:
            with ready:
                stop.set()
                ready.notify_all()
