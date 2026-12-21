---
packages: @parcha/agentrun-serve
kind: fix
---
Result moderation now covers monid endpoint answers, a provider's error included, as it covers MCP results (`AGENTRUN_RESULT_GUARD`, `result_guard` lines with `surface=agentrun_mcp server=monid`). In `gate` a withheld answer is not filed. A call is never sent twice for a check: with no verdict the held answer is checked once more, then withheld with a notice saying not to call again. A delivered long answer is filed whole, so what is past the first 64,000 characters is not checked.
