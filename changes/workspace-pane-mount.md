---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: feature
---
EXPERIMENTAL: a pane whose workspace has a workspace disk works on that disk, not on its agent's own disk. Its sandbox mounts the agent's workspace there, `agents/<agent>/workspace`, at `/workspace`, exclusively, through the image's root helper as before. It also mounts the whole disk read-only at `/ws`, so every pane reads every other agent's workspace live and writes none of them: a write under `/ws` fails with `EROFS`.

- `/ws` is mounted by a fixed script in the package (`mount-archil.ts` `VIEW`). The script runs as root through the provider's own exec, the same channel as the preflight, never through computerd and never as the tool user. The token goes on its stdin, never in an argument or a file, and only into the archil client's environment. The client mounts `--read-only` in a folder only root can enter (`/run/agentrun-view/disk`), with a 2-second listing cache. That mount is bound at `/ws` and remounted read-only, so the kernel refuses every write there. The box image and its helper are unchanged (recipe hash `b9cd4d21a445`). The script moves into the helper at the next box bump.
- A pane's folder on a workspace disk is never forced. Found held, it is handed over only by the server's takeover (`folder-takeover.ts`): when Archil lists every delegation on it as orphaned and the provider lists no other box recording a mount of that folder. A hold that still reads live is checked again for up to 20 s, because a box the claim just released takes Archil a few seconds to mark orphaned. Otherwise the pane is refused in words, and nothing is revoked.
- A mount spec's `view: true` asks for `/ws`. It goes with an agent's workspace only, is recorded in the mount label, and is read back from the mount table: an archil mount of the same disk, read-only, at `/ws`.
- A pane in a workspace with no disk, or whose disk is still being made, stays on its agent's own disk as before.
