---
packages: @parcha/agentrun-serve
kind: fix
---
A `computers_call` read over MCP is now answered whole, never cut inside its data. Before, `files.read`, `process.read` and `tar.pull.read` answers over 64 KiB were cut mid-value, so a read of more than about 48 KiB of binary could not be used. `files.read` and `process.read` now return the most bytes that fit, worked out from how the answer is written: base64, or text cut on a character so it stays text. A shortened answer has `eof` (for `process.read`, `exited`) false, a `nextOffset` to read on from, and a note giving the length and the next offset. `tar.pull.read` asks for no more bytes than fit. A text answer now keeps a leading byte order mark; before, it was dropped. Answers that already fit are otherwise unchanged. `exec.run` output, `screen.watch` frames and long lists are still cut.
