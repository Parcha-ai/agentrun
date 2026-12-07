---
packages: @parcha/agentrun-kernel
kind: fix
---
A replay-safe tool call that a CLI harness (Claude Code, Codex, OpenCode, the ACP harnesses) reruns on resume after a crash or a lapsed claim now runs only with the tool name and input its intent recorded. The transcript the rerun is read from is a file the run's own processes can write, so a call whose transcript names another tool or gives other input is not rerun. The CLI answers it as interrupted, as for a call that may not run twice.
- A released call is also not rerun when the tool bridge has no tool by that name, for example a harness's own built-in that it marks replay-safe. The CLI answers it as interrupted, and the model never reads "unknown tool".
- A built-in tool call that is recorded after it ran (its end reported with no start) now takes its harness's replay policy for its name. Before, it was always replay-safe. Most built-ins are not, so a lapse between its intent and its result now leaves it answered as interrupted. Before, it was handed to the tool bridge, which answered "unknown tool".
