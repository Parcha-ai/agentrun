---
packages: @parcha/agentrun-harness-claude
kind: fix
---
A Claude Agents turn whose final answer went with the output the run's cap limited it to now says so on its `turn_end` (`capCut`: the cap, and the least cap that sends the answer whole), as a Codex turn does. A capped run cut that way fails in the cap's words ("the run's $X cap stopped the model ... raise the cap to at least $Y"), no longer as cut at the model's own output limit.
