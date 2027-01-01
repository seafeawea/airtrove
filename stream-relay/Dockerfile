FROM metacubex/mihomo@sha256:56cc59a16cd78486be9d02b48a3d43ce2581c49e3392f16022ce8b79a6599cfd AS core
FROM python:3.13-alpine@sha256:2dafa4c95926379dcc636436837cce19e084c7c42cf65f141e011529febca06e
RUN pip install --no-cache-dir aiohttp==3.14.5 PyYAML==6.0.5 && adduser -D -h /data relay
COPY --from=core /mihomo /usr/local/bin/mihomo
COPY relay.py /relay.py
USER relay
WORKDIR /data
CMD ["python", "-u", "/relay.py"]
