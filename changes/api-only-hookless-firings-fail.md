---
packages: @parcha/agentrun-serve
kind: fix
---
An API-only server (`AGENTRUN_API_ONLY=1`) with no launch hook no longer starts a trigger's run on its own keys. Such a server already refused to make or turn on a trigger that starts runs. A trigger made earlier stayed on, though: one made while the hook was set, or before the profile. After a restart without `AGENTRUN_LAUNCH_HOOK_URL` and `AGENTRUN_LAUNCH_HOOK_SECRET`, its firings started runs here, past the backend in front. Each such `start_run` firing now fails at once, never retried, with `unsupported_here` and words naming the two settings. The failure counts toward the trigger's streak, so the trigger turns itself off after five in a row. Set the hook again, then turn the trigger back on. A full server, and an API-only server with the hook, are unchanged. A `message_run` firing is sent as before.
