---
packages: @parcha/agentrun-computer
kind: fix
---
A Vercel Sandbox upload no longer fails when its command exits before stdin is closed. The upload's command stops reading once it has every byte, so Vercel can answer the close with `404 command_not_found_or_exited`; the provider now reads that answer as stdin already ended. Any other refusal of a close still fails.
