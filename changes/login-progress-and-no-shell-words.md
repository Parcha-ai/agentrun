---
packages: @parcha/agentrun, @parcha/agentrun-serve
kind: fix
---
`agentrun login --to` now tells you what it is doing while you approve the code and which workspace you signed in to. Where a browser opens (not in CI, a display on Linux), it opens the approval page with the code filled in, as `agentrun open` does. On a terminal it shows the time left to approve, on one line it clears when the wait ends. When it finishes it prints `Signed in to <workspace> (<id>).` on stderr, read from `GET /caller` with the new key on a server that serves it, else the server's address. Its stdout answer is unchanged. An approval page on another origin than the server's is still shown with its warning, never opened.

On a server where agents without a computer have no shell, every message an agent's owner or its run sees now says just that, and the fix: "Agents without a computer have no shell on this server. Give the agent a sandbox computer to use bash." This covers the agent save or deploy refusal, a run's refusal of `bash` or the background-command tools, `capabilities.places.default_reason`, the no-computer choice in `GET /v2/computers`, and the checkout note. They no longer name the storage region, its serverless exec, or the Docker box. The start banner, read by the server's operator, still names the region.
