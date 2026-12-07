---
packages: @parcha/agentrun-serve
kind: fix
---
When the pinned Codex can't be fetched, on the runner or in a box, the error now gives npm's reason (`npm could not fetch the pinned Codex: ECONNREFUSED: FetchError: request to … failed`) instead of a bare `Command failed: bash -c …`. `npm pack --silent --json` leaves the reason only in its JSON answer. The script prints its code and summary on one line, with any URL's user and password, its query, an npm token and any `_auth…` value replaced by `***`. npm's `detail` is never shown. Nothing is left behind, and the integrity check is unchanged.
