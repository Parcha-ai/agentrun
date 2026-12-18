---
packages: @parcha/agentrun-serve
kind: feature
---
`agentrun-jail pane --network-only --listen N`: a network-only pane whose CLI may listen on loopback, through listening sockets the jail makes and nothing can connect to. It's for a CLI that won't start without listening (one that binds `127.0.0.1` port 0, listens and reads its port back) and that nothing connects to while it runs. Nothing starts it yet. The server's use of it comes next.
- **The jail's listeners:** before the CLI starts, the jail makes N TCP listeners on `127.0.0.1`, each held to the loopback device, at a port the kernel picks. Each requires a TCP-MD5 signature (`TCP_MD5SIG_EXT`, every address) under a random key the jail drops at once, so the kernel drops every connection attempt. Nothing on the host can connect to them: not the server, not another pane, not another process of the same user.
- **The CLI's bind:** the pane's filter hands `bind()` to the jail. The k-th bind of an IPv4 address (address length 16) gets the jail's k-th listener, put at the descriptor it named (`SECCOMP_ADDFD_FLAG_SETFD`), and answers 0. The CLI reads its port back with `getsockname`. The jail reads nothing of the CLI, so an exec-only (non-dumpable) program is answered the same. Every other bind (IPv6, whose link-local addresses would move a socket off loopback, or one past N) is `EACCES`, and Landlock grants no bind port besides.
- **listen, accept, setsockopt:** `listen()` answers 0 and never runs, so no socket the jail made for a connect ever listens. `accept()` and `accept4()` run, on listeners nothing reaches. `setsockopt()` refuses a TCP-MD5 or TCP-AO key (taking the listener's key off would open it) and `SO_REUSEPORT`; every other option goes through, as a runtime sets them (`SO_REUSEADDR`, `TCP_NODELAY`, keepalive).
- **The gate:** with `--listen`, the gate also makes one such listener. Where the host can't (a kernel without `CONFIG_TCP_MD5SIG`), it refuses with why, exit 126, and nothing runs, so the caller runs the CLI as it would have without the jail. Where it holds, the gate line ends `listening: N sockets the jail made, on loopback, which no peer can connect to`. `--listen` takes 1 to 8 and needs `--network-only`.
- **`agentrun-jail pane-rows --listens N`** adds its rows:
  - each listen made as a CLI makes one is the jail's listener, on loopback;
  - nothing in the pane connects to it;
  - a bind past N is refused;
  - a listen on a socket the jail didn't bind makes nothing;
  - taking the TCP-MD5 key off, adding a TCP-AO key, and sharing the port are refused.
  The IPv6 link-local bind row holds under it too.
