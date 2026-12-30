---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: feature
---
The computer package has a browser that reaches only the hosts you list: provider `archil-browser`, one Chromium in an Archil sandbox of its own. `create` takes `network: { allow: ["app.example.com"] }`, 1 to 64 exact names, over HTTPS on port 443. Archil's outbound rule holds the list outside the sandbox and the browser's own proxy holds it inside. A create whose rule Archil does not read back exactly deletes the sandbox and fails. `connect` answers a DevTools address that opens only with its two headers.
- No agent setting can give a browser a list yet, so no server offers it: Settings does not list it, `auto` never picks it, and an agent that names it is refused, with the reason.
- A provider's `unserved` may now name a kind its capabilities serve. That kind leaves its `kinds`, and a setting that asks for it is refused in the descriptor's words.
- `AGENTRUN_COMPUTER_LIVE_ARCHIL_BROWSER=1` runs its conformance, which makes one billed sandbox.
