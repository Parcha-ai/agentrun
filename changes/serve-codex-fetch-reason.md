---
packages: @parcha/agentrun-serve
kind: fix
---
When the pinned Codex can't be fetched, on the runner or in a box, the error now gives npm's reason (`npm could not fetch the pinned Codex: ECONNREFUSED: FetchError: request to … failed`) instead of a bare `Command failed: bash -c …`. `npm pack --silent --json` leaves the reason only in its JSON answer. The script prints its code and summary on one line, with any URL's user and password, its query, an npm token and any `_auth…` value replaced by `***`. npm's `detail` is never shown. Each fetch works in a folder of its own and puts the checked package in place with one rename into `pinned/`, so fetches at once into a shared cache no longer remove each other's files, and a package in place is never moved. Each machine fetches the pinned Codex once more: the old `package/` folder, which an interrupted fetch could leave half done, is no longer read. Nothing is left behind, and the integrity check is unchanged.
