---
packages: @parcha/agentrun-serve
kind: fix
---
`agentrun-jail pane`: a pane's TCP reaches loopback alone. Landlock's port rule holds by port, for any address, so before this a pane's own port numbers also reached another host listening on them, and the runner's own addresses that aren't loopback.
- Every TCP socket a pane's CLI asks for is now made by the jail: the pane's filter hands each `socket()` it lets through to the jail (a seccomp listener), which makes the socket, binds it to the loopback device, and installs it in the CLI as the call's answer. An unprivileged process can't change or clear that binding, and a connect from it to any address but loopback gets no answer. Landlock's port rule still holds each connect.
- Nothing new is needed of the host: no capability, and kernel calls Linux 5.14 has (a pane needs 6.7). A pane whose filter can't hand its listener to the jail is refused with exit 126, and a socket the jail can't make or bind is refused to the CLI with that error.
- `agentrun-jail pane-rows` adds rows for a TCP socket not held to loopback (over IPv4 and IPv6), taking it off loopback, and a connect to the runner's own address on the pane's port (over IPv4 and IPv4 over IPv6), given `--host-addr`.
