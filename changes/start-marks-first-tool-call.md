---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: feature
---
A run's step marks now cover its first tool call from the gate to its result: `loop.gate` and its parts (`loop.gate.intent`, `loop.gate.wrap_up`, `loop.gate.spec`), `loop.tool.checkpoint`, `loop.tool.flush`, `loop.tool.calls`, `loop.tool.before_result` and `loop.tool.result`, plus `computer.hop`, `computer.stored` (`pages`, `entries`), each `computer.provider_attach` (`ordinal`, `caller`) and each `computer.sync` (`why`, `listed`, `put`, `coalesced`, `failed`).
