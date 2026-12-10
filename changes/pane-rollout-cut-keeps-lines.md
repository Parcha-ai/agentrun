---
packages: @parcha/agentrun-serve
kind: fix
---
A pane's mirrored session file stays one its CLI can resume when the run's carried values are cut from it. The runner's journal cuts each piece of the file (whole lines of JSONL) of the values the run carries, such as a granted 1Password key. Where that cut could not cut a value in place (one only found by decoding, a value percent-encoded twice for instance) or a piece's decodings passed its read budget, the whole piece was written as `[redacted]`, with its lines and its newline gone. The file a later claim restored then held a line that is not JSON, with the next piece's first line glued onto it. A piece is now cut line by line and, within a line of JSON, string by string: every line stays, every JSON line still parses, a line with nothing to cut is kept byte for byte, and no carried value is left in any form.
