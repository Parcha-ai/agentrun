---
packages: @parcha/agentrun-serve
kind: fix
---
EXPERIMENTAL (panes): a pane CLI that runs without the jail now has its network held wherever the host allows. Before, it had the runner's whole network.
- **Where it applies:** any pane CLI that would run bare, whatever the reason. That covers a host with neither signal tier, and a Claude Code pane under tier B alone. Such a CLI now runs in the network-only jail (`agentrun-jail pane --network-only`).
- **What it reaches:** its TCP is held to loopback, with connects only to its own ports (its model proxy, bridge and MCP server). It never reaches the cloud's metadata service, another host, or another server port. It reads no other process's `/proc/<pid>/environ`. Its files stay unconfined.
- **The log line** says which, after the why: `pane_isolation: none (<why>; network: TCP to its own ports on loopback alone)`, or `network: open: <why>`.
- **Where it stays open:** a host below Linux 6.7, a host with no seccomp listener, and a server with no jail installed. An agy pane stays open too: its language server listens, and the network-only jail takes no listening socket.
- **Failures:** any other failure of the network-only jail's probe fails the pane, as the jail's own probe does.
