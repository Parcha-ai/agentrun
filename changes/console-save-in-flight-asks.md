---
packages: @parcha/agentrun-serve
kind: fix
---
Leaving a workflow or agent editor while a save or create is on its way now asks first, and the browser's warning on closing the tab stays on until the save lands. Before, the move went through on the bet that the save would land: a save another tab beat (a 412) or that the network dropped took the edits with it, with no page left to say so. A Reload after a save conflict that cannot read the agent now says so in the conflict's place and keeps the edits on screen; before, nothing changed and the stale conflict stayed. An address with a malformed %-escape (`#/workflows/%E0/edit`, `#/agents/%E0`) now opens that section's list instead of crashing the page.
