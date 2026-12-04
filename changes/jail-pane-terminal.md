---
packages: @parcha/agentrun-serve
kind: feature
---
`agentrun-jail pane` keeps the terminal its caller made outside it as the CLI's own, under either tier, so a terminal CLI (Claude Code, agy) runs in a pane drawn on a terminal its host holds.
- The jail leads a session with stdin's terminal as the session's terminal. Started as that terminal's session leader (forkpty then exec, as node-pty starts a program, and as `agentrun-runas run` execs), it keeps the session. Handed a terminal no session holds, it takes it (TIOCSCTTY, never from another session). The CLI runs in the jail's foreground group, so `/dev/tty` opens, and resizes and the person's ^C reach the CLI. The jail takes ^C, ^\ and ^Z and does nothing. A terminal it can't take (another session holds it, which could read what the person types and set its echo, or it is open write-only) refuses the pane with exit 126, and nothing runs: exec the jail from forkpty, never from a shell that forks it.
- A pane still makes no new terminal of its own under its caller's uid (tier B): the terminal comes from outside.
- `agentrun-jail pane-tty`, run as a pane's program on such a terminal, checks each of these, including the ^C its caller types, and exits 0 only if every one holds.
