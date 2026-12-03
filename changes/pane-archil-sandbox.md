---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: feature
---
EXPERIMENTAL (a Codex pane, `AGENTRUN_PANE_SANDBOX=archil`, a server that keeps runs on an Archil disk): a pane's commands run in the agent's own Archil sandbox. It is one persistent microVM per agent, in the disk's region, with the agent's workspace folder mounted at `/workspace`. On the old path, the box sat a region away from the disk, and every file-system call paid that distance: about 63 ms per round trip from E2B (Oregon) to an `aws-us-east-1` disk. Measured on a repository of about 8,000 files, both paths through the pane:
- Walking the repository took 0.7 s instead of 62 s.
- `git status` took 1.2 s warm; on the old path it stalled until it was killed.
- `pnpm install --frozen-lockfile` took 33 s; on the old path it had not finished after 900 s.
- A coding turn that builds the dsl package and runs its whole suite (1,018 tests) took 1 min 34 s.
- The first command after the pane was idle took about 4 s instead of a full sandbox start (173 s).

The sandbox is found by its labels (the server, the agent and the disk). A paused one is resumed, a stopped one started, and none is made. It is let go by a pause, which keeps its memory and processes and bills no compute; it is never deleted. A sandbox that failed is deleted, and a new one made. Programs run as the tool user (uid 2510) with the protocol's minimal environment. The launch's box allow list is the sandbox's Archil firewall, so no egress relay is involved. The pinned Codex is fetched once into the sandbox's own root filesystem, which the sandbox keeps.

When the pane is idle, the sandbox is suspended (paused) instead of let go. Codex's exec-server lives on through the pause, and so does Codex's connection to it. The next call that needs the sandbox resumes it and attaches each process again, from the byte after the last one received, so no output is lost. Before, an idle pane killed exec-server, and Codex showed "Reconnecting to server…" until its next command. A read never wakes the sandbox, and a pause waits for any call to the sandbox that is under way. A connection lost while the sandbox runs is attached again at once.

A pane start is no longer refused for the place or computer the agent names, since the pane runs on neither: its agent loop is on the runner and its commands in the agent's sandbox. Before, an agent `agentrun codex` made with its default E2B sandbox could not start a pane on a server without an E2B key ("E2B needs its key E2B_API_KEY saved"). Every other run of the agent is still checked against its own computer.

A pane's start fetches the runner's pinned Codex while the agent's repository is cloned, not after it. The fetch goes into the server's data directory instead of the machine's home, so a hosted server, whose home is new at each deploy, fetches it once. Measured on a hosted server: the fetch took 11 s, and the clone 17 s on an agent's first start.

Before a sandbox is made or started, every delegation on the agent's disk held by a client that is no longer connected is revoked. Archil never lets one go on its own, and a mount it blocks fails at boot (for example, a disk left held by a sandbox that was killed). A resume never revokes anything. A new sandbox's mount waits up to 60 s for a live holder, such as a server command on the disk.

The `disk` SDK moves from 1.12.0 to 1.17.0, the first version with sandboxes that clears the release-age gate. Its client is given `maxThrottleWait` (the SDK's own default, 10 s).

Failure behavior and limits:
- While the sandbox exists, it holds the disk. A server command on the disk sees it read-only, and sees the sandbox's writes only once the sandbox pauses. `push_branch` therefore reads what the last pause left.
- The sandbox answers only `exec.run` and `process.start`, `read`, `write` and `signal`. Any other computer call answers `unsupported`.
- A process that can't be attached again after a resume is reported as exited to its reader.
- The SDK reads `ARCHIL_MAX_THROTTLE_WAIT` from the environment in its constructor even when the option is given. If that variable is set to something that is not a number, the client throws.
