---
packages: @parcha/agentrun-kernel, @parcha/agentrun-harness-codex, @parcha/agentrun-serve
kind: fix
---
On Codex and OpenCode, a conversation whose request for a summary the model refuses for its length goes on. The summary is asked for once more with older long texts shortened, the person is told so, and the conversation itself is kept whole. Where even that does not fit, the turn ends in plain words.
