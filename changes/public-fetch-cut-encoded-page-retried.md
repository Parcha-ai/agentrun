---
packages: @parcha/pi-browser
kind: fix
---
An encoded page with no `content-length` whose connection closes before its encoding has ended is now a failed read that can be tried again (`command_failed`, retryable), worded `the page ended before its gzip stream did`. Before, it came back as the page cut short, with no error. This applies to `publicFetch`, and so to `web_fetch`'s direct fetch.

undici's fetch decodes leniently, as cURL does, and it takes the close of a reply with no `content-length` or `transfer-encoding` for the body's end. So a compressed page cut by a closed or reset connection read as a short page.

- Held: a 2xx reply with no `content-length` and no `transfer-encoding` whose one content coding is `gzip`, `x-gzip`, `br` or `deflate`. Its bytes also go through a strict decoder, whose output is dropped. When the reply ends before that decoder's stream does, the read fails. `deflate` is read as undici reads it: zlib-wrapped or raw by its first byte.
- Unchanged: a reply with a `content-length` (the stated-length rule) or `transfer-encoding`; a reply naming more than one coding, or none; a reply with no body byte; any other decoder error; and `publicDownload` and `publicHead`.
- The page is fetched once. The failure only says the read can be made again.
