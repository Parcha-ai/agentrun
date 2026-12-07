---
packages: @parcha/agentrun-harness-acp
kind: fix
---
Under `"work": "fresh"`, a session folder that is the server user's own but writable by its group or by others is now made the user's alone (mode 0700), and the agent starts. Before, it was refused with `ACP_WORK_NOT_PRIVATE`. A folder can come out group-writable from a parent's setgid bit, a umask of 002, or a host that lays a run's folders group-writable. The folder is opened without following a link and changed through that descriptor. A link, a file, or another user's folder is still refused. The agent's work, home and temporary folders inside it are removed and made again at each start, as before, so nothing put there while it was writable is kept.
