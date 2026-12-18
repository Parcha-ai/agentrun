---
packages: @parcha/agentrun-serve
kind: fix
---
A runner's close now says what it dropped even with OTLP logs off. Before, the note for stdout or stderr bytes its reader had not taken within the close's wait went only to a log record, so with no logs endpoint set it went nowhere. Now, with logs off, it is written once to the other stream: a single write of under 4 KiB to a pipe or terminal, given up at once if the pipe cannot take it, so the close stays within its 2 s bound. When both streams are holding bytes there is nowhere to write it, and nothing is written. The exit code does not change.

A reader that goes away partway through the close is now said too. Its stream's bytes used to count as written, so up to the 2 MB it held could vanish with no word. They are now reported as lost, in the log record or, with logs off, on the other stream. A later write to that stream during the close no longer ends the runner with an unhandled EPIPE.
