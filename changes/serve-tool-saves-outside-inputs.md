---
packages: @parcha/agentrun-serve
kind: fix
---
A file a tool makes is no longer saved into a run's `inputs/`, the folder of what the caller gave the run (its uploads and its message). The tool gate refuses a browser screenshot's `save_as`, a `computer_screenshot` `save_as` and a `web_save` `path` at or under `inputs/`, in words that say why and to give a path outside it. Before, such a file was saved there, and on later turns the run's manifest listed it among the caller's input files. The path is held as the filed-folder check holds one: `./`, `//`, `..` and absolute spellings by every name of the run's folder, case folded. The agent's own `write` and `edit` of a file in `inputs/` still run.
