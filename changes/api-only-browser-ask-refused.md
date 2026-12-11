---
packages: @parcha/agentrun-serve
kind: fix
---
On an API-only server (`AGENTRUN_API_ONLY=1`), an agent's browser hand-over (`browser_request_handoff`) is now refused at once, and the run carries on. Such a server serves neither the run's live view nor `POST /runs/{id}/browser/hand-back`, so no one could ever answer the ask. Before this fix, the run still parked on it as `input_required` with `pending.kind: "browser"` for up to 15 minutes, holding its browser session open and billing it, and a backend that ends runs it can't answer then lost the whole run. Now the agent's tool result reads "No person could take the browser: this server serves the run API alone, with no live view and no hand-back, so no person can answer a hand-over here. Find what you needed another way …" and the agent goes on. Capabilities on such a server say `features.browser_live.take_over: false` and `ask: false`.

The server writes the fact to its store at start (settings key `browser.no_person`), and each run's browser reads it there when it binds, so runners don't need the server's switch. A runner from an earlier release doesn't read the key and still takes the ask until it is upgraded. A server that isn't API-only is unchanged.
