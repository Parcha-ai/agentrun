---
packages: @parcha/agentrun
kind: fix
---
`agentrun share RUN --dry-run` against a hosted API no longer prints and opens a share preview link that answers 404. The CLI first asks the server for the run's preview page, with no token. It names and opens the page only when the server serves it, as a local `agentrun-serve` does. A server that serves no page gets no browser and no link: the CLI says the preview is local-only and that the printed summary is the run's review. The JSON summary's `page` is `null` there, with `--out` as well.
