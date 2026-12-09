---
packages: @parcha/agentrun-serve
kind: feature
---
The outbound webhook can be set where the server starts: `AGENTRUN_WEBHOOK_URL` with `AGENTRUN_WEBHOOK_SECRET`, a `whsec_` secret you make and give the receiver, as the launch hook's pair is. Every message is then signed with that secret. `GET /v2/settings/webhook` answers `signing: "env"` and the secret's metadata with `source: "env"`, never the secret, and `GET /v2/capabilities` answers `features.webhooks.env: true`. `PUT`, `DELETE` and the secret's rotation are `409 key_set_by_server` for the API token and the owner's session alike. A webhook saved before is kept and used again once the server starts without the variables.
Only one of the two variables, a URL that is not https (plain http only to this machine), or a secret that is not a `whsec_` secret of 24 bytes or more stops the start, and the error never holds the secret. This is for a server with accounts off and reachable beyond loopback, where no caller may be shown a secret the server mints: there, a webhook could not be set up with a secret anyone knows.
