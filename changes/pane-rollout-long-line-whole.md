---
packages: @parcha/agentrun-serve
kind: fix
---
A pane's session file line longer than one mirror read (16 MiB) now reaches the journal whole, so the file a later claim restores still parses. The mirror used to send such a line in pieces, each cut at a character's start. The runner's journal cuts each piece of the run's carried values line by line, and half a line is not JSON it can cut as a record. When the cut answered a half whole (a carried value only found by decoding, or decodings past its read budget, even with no value in it), the restored line was `[redacted]` with the rest of the line glued on. On resume, Codex skips such a line and pi loses every entry before it. The mirror now reads a line up to 32 MiB whole, waiting for its end, and sends it in one piece. A longer line still goes in pieces.
