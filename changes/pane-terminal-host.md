---
packages: @parcha/agentrun-serve, @parcha/agentrun
kind: feature
---
EXPERIMENTAL (a pane): a terminal host for a CLI that draws its own terminal UI on the runner, and the CLI side that shows it. The host runs each conversation's CLI under a pseudo-terminal, keeps its screen in a headless terminal, and serves viewers over one token-protected WebSocket each: terminal bytes as binary frames, control (hello, ready, resize, ping, exit) as JSON text frames. A viewer that attaches gets the current screen in one frame, the latest active viewer sets the size, a viewer that falls more than 1 MB behind is dropped rather than waited for, and a stop ends each CLI's whole process group. On the person's machine, the terminal goes raw and is piped. Keys typed before the first attach are sent once it is ready. A dropped connection attaches again to the same terminal. Ctrl-] leaves with the CLI still running. Ping round trips and time to first screen are measured. Not wired to a pane CLI yet.
