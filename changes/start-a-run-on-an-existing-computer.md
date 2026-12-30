---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
A run can work on a sandbox you made, in place of one this server makes: start it with `"computer": { "kind": "sandbox", "provider": "archil", "existing": "<its id>", "folder": "/work/repo" }`. You keep the sandbox and pay for it, and you alone start, pause and delete it. The agent works in that folder on the sandbox's own disk. Follow-up messages go on there, and one run has the sandbox at a time.
- It is off until the operator lists token ids in `AGENTRUN_EXISTING_COMPUTER_TOKENS` on a server with a launch hook; only those tokens may name a sandbox. `features.existing_computer` says whether it is on.
- The sandboxes are in one Archil region: `AGENTRUN_COMPUTER_ARCHIL_REGION`, else the region of the server's Archil disks. It need not be the region of the runs' folders. A region other than that of the server's disks uses its own key, `ARCHIL_API_KEY_<REGION>`.
- The sandbox's outbound network rule must be "deny everything". The server puts its id in no read, event or export of the run.
- The run's read says when you may pause it: `computer.in_use` is true while a turn works there, and `computer.answered_at` is when the sandbox last answered. A turn that finds it paused asks the launch hook (`computer_needed`).
- Such a run is on the `pi` harness and has no `browser`, no learning, no GitHub or 1Password token, and no tool that works on files this server holds. A start that asks for one is refused, and names it.
