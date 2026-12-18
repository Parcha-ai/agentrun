---
packages: @parcha/agentrun-serve
kind: feature
---
`agentrun-jail pane --network-only`: a pane mode that holds a CLI's network and leaves its files open. It's for a CLI its caller would otherwise run without the jail: on a host with neither signal tier, or a CLI the full jail can't hold (one that reads its own `/proc/self` under tier B alone). Nothing starts it yet. The server's use of it comes next.
- **TCP sockets** are the jail's, held to the loopback device, as in a held pane. The pane's filter refuses every other socket kind, plus bind, listen, accept, TCP Fast Open and io_uring.
- **Connects:** Landlock's TCP rule allows the `--connect` ports alone (ABI 4, Linux 6.7). It handles no file right but REFER, granted beneath `/`, so renames across folders still work.
  - With the hold, a pane reaches its own ports on loopback and nothing else: not the cloud's metadata service, another host, the runner's other addresses, or another runner port.
  - The kernel checks each connect. The jail reads nothing of the CLI, so a CLI started non-dumpable (an exec-only program, as the image's `node` is) is held the same.
- **The CLI's own Landlock domain** is nested in the jail's, as in every pane. It refuses a ptrace-mode read of a process outside the domain (the runner's `/proc/<pid>/environ`, its memory). At ABI 6 it also keeps the CLI's signals to its own domain.
- **The pane's end** SIGKILLs the jail's own descendants, each held by a pidfd and checked still its child. It never uses `kill -1`, which with no signal tier would reach every process of the runner's uid.
- **What it doesn't hold:** files. The CLI runs as its caller's uid, so it reads and writes what that uid may: the runner's files, the keys in them, and code an unconfined process of that uid runs later. Below ABI 6 it may also signal the runner's processes. It stops a CLI told to fetch something, not one working to escape. A uid of the pane's own (tier A) closes the rest.
- **The gate:** it refuses, with exit 126 and nothing run, where it can't hold the network: Landlock below ABI 4, or no seccomp listener for the hold (seccomp refused, or EBUSY under a filter with a listener of its own). Where it holds, the gate line says `network only: ...`. `--read` and `--write` are refused with it, since it confines no file.
- **`agentrun-jail pane-rows --network-only`** counts the network, filter and process rows. It names the file rows, and below ABI 6 the signal rows, as residual. Every pane's rows gain three:
  - a loopback port not its own, over `::1`;
  - its own port over `::1`, where the host has `::1`;
  - a connect whose address another thread flips to a port not its own during the call, counted only when every try made a socket.
