---
packages: @parcha/pi-browser
kind: fix
---
publicFetch now holds a zstd page with no content-length or transfer-encoding to its zstd stream's own end, as it already does gzip, br and deflate. A page whose connection ends before that end fails as a read to make again, not as a raw TypeError. The strict decoder uses undici's own zstd window limit.
