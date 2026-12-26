---
packages: @parcha/agentrun-serve
kind: fix
---
Reading an ended run's timeline page by page builds it once: the pages after the one asked for are made with it and kept, each checked against what it was made from when it is asked for. Before, each page read and rendered the whole run again. When an ended run's answer isn't kept, or no longer stands, the server logs `answer_not_kept` with a one-word reason, and `answers_dropped` when kept answers make room for others.
