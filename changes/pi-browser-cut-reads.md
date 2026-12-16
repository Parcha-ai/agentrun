---
packages: @parcha/pi-browser, @parcha/agentrun-serve
kind: fix
---
`publicDownload` and `publicHead` now report a file that was cut on its way the same way `publicFetch` reports a cut page: as a `command_failed` failure with `retryable: true`. Before, they threw undici's raw `TypeError: terminated`, or returned part of an encoded file with no content-length as if it were the whole file. A body counts as cut when it ends:
- short of its stated content-length;
- before its last chunk;
- before the end of its gzip, br, deflate or zstd stream;
- because its connection dropped while it had no stated length.

All three readers decide this from the error's cause code, never its message. A close-delimited body with no encoding still ends wherever its connection closes.
`computers_push` answers a `url` whose download can be tried again with a retryable `unavailable` result. Any other download failure is still a refusal on `url`.
