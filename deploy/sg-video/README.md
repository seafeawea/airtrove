# Singapore OneDrive relay

Install relay.py and blocks.py together in /opt/airtrove-video, owned by root and readable by the service. Install airtrove-video.service under /etc/systemd/system. Run systemctl daemon-reload and restart airtrove-video when idle. Keep 127.0.0.1:18191 private. Configure the HTTPS reverse proxy to strip Cookie, Referer and Authorization and avoid recording signed paths. Run python -B -m unittest discover from this directory before deploying.

## Caching

The service uses systemd's private CacheDirectory. Without CACHE_DIRECTORY the old streaming path remains available. The disk holds up to 3072 blocks of 1 MiB, with a 1 GiB free space reserve for writes. The in-process LRU holds up to 16 blocks. Disk recency is tracked in memory and initialized from file modification times after restart. Cache files contain unencrypted media bytes. Files remain until evicted or purged. To clear them, stop airtrove-video, run systemctl clean --what=cache airtrove-video and start the service again.

The Worker authorizes the signed ticket. The relay reuses resolved locations for at most 60 seconds and never past ticket expiry. A successful OneDrive HEAD and strong ETag are required for cache hits. Keys include the user, storage, object, origin hostname, version and size. Missing validators and first-block failures fall back to streaming. An upstream error after output begins terminates that response so the client can retry instead of mixing versions.

## Diagnostics

X-Airtrove-Cache reports the first requested block (memory, disk, miss, joined), or validated for HEAD. No header means passthrough. Server-Timing reports sg_resolve, sg_drive (HEAD or passthrough headers) and sg_block (first block). They exclude the client link. For MP4, HEAD with X-Airtrove-Resume set to whole seconds schedules a best-effort warmup for the leading index (up to 8 MiB) and two blocks near the preceding sync sample. Only one warmup runs at a time. Ordinary GET requests can read ahead up to 16 blocks, using at most two background readers across streams. No transcoding is performed.
