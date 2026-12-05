---
packages: @parcha/agentrun
kind: fix
---
`agentrun deploy` of a package folder with no `--to` and no lock now goes to the server `agentrun login --to URL` signed the CLI in to, and says which one (`To <address>, the server this CLI is signed in to`). Before, a first deploy right after `agentrun login` refused with "Where to? Pass --to URL" (exit 2). Signed in nowhere, that refusal now names both fixes: `--to URL`, or `agentrun login --to URL`. A deploy after the first still reads its target from the lock, `--to` still wins, and an agent of an install (`agentrun deploy AGENT_ID`) still needs `--to`.
