---
packages: @parcha/agentrun
kind: feature
---
`agentrun deploy` names the workspace it deploys to, and links the agent's console page. Where the target serves `GET /v2/caller`, the plan's header, the apply question and the `Deployed` line say `in the workspace "NAME" (ID)`, the workspace the key acts in. After the apply, an `Open it:` line gives the agent's `console_url`. The JSON on stdout gains `workspace` (`{id, name}`, else null) and, on a deploy, `console_url` (else null).
- The caller is read after the upload and its plan, so a deploy refused before them still sends nothing. A target that serves no caller, names no workspace, or fails the read gets no workspace words, and the deploy goes on. A console page read that fails takes nothing back from an applied deploy. Each of the two reads gets 5 s, its answer's body included; one that takes longer is read as failed. With `--pause-source`, the source's schedules are paused before the console page is read.
