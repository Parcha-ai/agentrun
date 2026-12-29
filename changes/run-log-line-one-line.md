---
packages: @parcha/agentrun-serve
kind: fix
---
A run's log line is written as one line of text on its runner's log. A run in its own process posts its log lines (its own and its harness's) to the runner, which writes each after the run's cut, at most 16,384 characters of it shown and then a note of its size, as before. Each line break in the line (`\n`, `\r`, U+2028, U+2029) and every other control character but the tab, a terminal's escape sequences included, is now written as its escape (`\n`, `\r`, `\u001b`, ...), so one post is always one line. The escape comes after the cut, so the cut still finds a held value as the run wrote it. The runner's other lines about a run, built from text the run's process sent, are written the same way.

A log line the run's process posts that is not text is no longer converted to text, which ran its `toString`. It is not written, and the runner logs "run <id>: its process posted a log line that is not text" once per run.
