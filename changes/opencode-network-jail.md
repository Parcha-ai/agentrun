---
packages: @parcha/agentrun-serve
kind: feature
---
The OpenCode adapter can hold OpenCode's network. With `provider.egress: { jail }`, OpenCode and everything it starts run in `agentrun-jail`'s network-only jail and connect to two loopback ports, the session's own model proxy and its own tool server: no other host, no UDP or DNS, no listener but its one server. A jail that is missing or refuses fails the turn (`model_login_egress`), and OpenCode never starts without it. No setting, provider or login turns this on, and a run without the option is unchanged. It needs Linux 6.7 or newer built with TCP-MD5 (`CONFIG_TCP_MD5SIG`), on x64, and an `agentrun-jail` of this release.
- `agentrun-jail pane --network-only` takes `--serve FD`, for a CLI that is a server to its caller: one listener on loopback, which only that caller can connect to. The kernel drops every connection that isn't signed with a key the jail keeps, and the jail hands its caller each connection over descriptor `FD`.
- `verifyOpenCode` and its kin take `{ start: false }`, which rests on the pinned sha256 and never starts OpenCode.
