---
packages: @parcha/agentrun-serve
kind: fix
---
`read` of a folder now answers with what is in it. Agents had no way to list their working directory: the file tools have no listing tool, and on a server with bash off, `read(".")` gave only `EISDIR: illegal operation on a directory`. The answer keeps those words and is still an error, since read opens files. It then lists up to 200 entries, a folder's with a trailing `/`, and says how many more there are. It's the same on pi, claude-agent and codex, which share these file tools.
