---
packages: @parcha/agentrun-serve
kind: fix
---
A run that learns reads its `# Learned` section after its output contract, at the end of its system prompt (before the effort guidance), on every harness. Under its owner's corrections it is told they cover everything it hands back, files it writes as its report included, and come before any output format; an ending a correction asks for goes just before the answer's closing json block, so a correction like "end your answer with X" reaches the report the run writes as well as its chat answer. The json block still ends the answer and nothing follows it. A run whose owner corrected nothing yet reads "Nothing learned yet.", with no word of corrections.
