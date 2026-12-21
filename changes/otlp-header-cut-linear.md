---
packages: @parcha/agentrun-serve
kind: fix
---
Redacting OTLP header and endpoint values from tracer lines, exported log records and fault reports now takes time linear in the line, for a value of any length or shape. The cut used to build one regular expression of every held value and look for each at every position of a line, which did quadratic work on repetitive values (36 ms for a 16 KB header value, four times more per doubling) and threw once a value passed about 32 KB, too large for the engine. That throw failed closed but silently: an oversized header switched off tracing, log export and fault reporting, and nothing said why. The cut now finds each value with a linear string search and merges the places it finds by the same rule, so its output is the same byte for byte, and a header value past 32 KB is cut like any other. If the cut itself fails, it returns `[redacted]` in place of the whole line. Servers whose OTLP headers are small see the same output as before.
