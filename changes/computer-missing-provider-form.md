---
packages: @parcha/agentrun-serve
kind: fix
---
An agent whose computer names a kind but no provider (`computer: {"kind": "browser"}`) is still refused (`definition.computer`, `missing`). The refusal now shows the form that names one, `{"kind":"browser","provider":"<provider id>"}`, and its `fix` says to add `definition.computer.provider`. Before, it ended "e.g. {"kind":"none"}", a setting with no computer at all, which removes the browser the agent asked for. The provider is left as a placeholder because this shape check doesn't know which providers the server offers (Settings → Computers lists them).
