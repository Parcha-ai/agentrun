---
packages: @parcha/agentrun-serve
kind: feature
---
A server says whether its launch hook is set. `GET /v2/capabilities` answers `features.launch_hook`, `true` or `false`, so a backend can check it before it relies on the hook's host deciding. An API-only server (`AGENTRUN_API_ONLY=1`) started without `AGENTRUN_LAUNCH_HOOK_URL` and `AGENTRUN_LAUNCH_HOOK_SECRET` hands its host nothing: no trigger firing, and no workspace's repository scan, which starts its run on the server. Before, nothing said so. Its start now prints one line at error level, `event=launch_hook_off level=error`, naming each in `off` and saying which two settings to set. A server with the hook, and one that is not API-only, print no such line.
