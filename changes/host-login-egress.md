---
packages: @parcha/agentrun-serve, @parcha/agentrun-harness-claude, @parcha/agentrun-kernel
kind: feature
---
`AGENTRUN_LOGIN_EGRESS=required` (Linux 6.7 or newer; default `off`) holds the network of the Claude CLI of a run on its host's model login (`model_access`) to `api.anthropic.com:443`. The CLI starts in `agentrun-jail`'s network-only jail, whose one way out is a forwarder in the run's own process, on a key made for that CLI. A runner that can't hold this refuses the run and never starts the CLI on the forwarder alone.
- Set it on every runner first, then on the server. While a runner that claims has not said that it holds the network, a server set `required` answers `features.model_login: false` and refuses a start with `model_access` (503, `details.reason` `model_login_egress`). A run it took keeps that: a runner that claims it later holds the network too, whatever its own setting, or refuses it. With the setting off on both, nothing changes.
- A refusal during a turn (another host, an address that is not public, the forwarder's key used by another process, the forwarder's end) ends the turn at once, with `model_login_egress` as the first word of the run's error.
- A run that goes on at a newer sign-in, or after a plan limit or a refused token stopped it, keeps its network held. While it can't be held, `features.model_login_generation` is false and a message that names a newer sign-in is refused (503, `model_login_egress`), with nothing written.
- A run moved to a model key no longer holds the login, so from its next turn its CLI is on the runner's network, as on every run on a key. `features.model_login_move` stays true where only the network of a login's CLI can't be held.
- `@parcha/agentrun-harness-claude`: a `login` that hands a token takes `egress: { jail }`. `@parcha/agentrun-kernel/host` also exports `childRunning`, `peerOf`, `pinOf`, `socketInodeNow`, `holderNote` and `peerCheckable`.
