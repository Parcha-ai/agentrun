---
packages: @parcha/agentrun-serve
kind: fix
---
A run that learns now reads its `# Learned` section after its output contract, at the end of its system prompt (before the effort guidance), on every harness. Under its owner's corrections it is told they cover everything it hands back, files it writes as its report included, and come before any output format; an ending a correction asks for goes just before the answer's closing json block. Before, `# Learned` sat between the instructions and the contract's "end your final answer with exactly one json block", and a correction like "end your answer with X" reached the chat answer but never the report the run wrote. The json block still ends the answer, so the structured output reads as before. A run whose owner corrected nothing yet still reads "Nothing learned yet.", with no word of corrections.
