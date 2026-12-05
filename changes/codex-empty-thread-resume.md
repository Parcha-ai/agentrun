---
packages: @parcha/agentrun-serve
kind: fix
---
EXPERIMENTAL (a Codex pane): a conversation the TUI opened and had not written in yet survives its connection dropping. Before, when the TUI came back (after a network drop or a server restart) it paused that conversation as unavailable until it was relaunched. Codex writes a thread's rollout only at its first message and refuses to resume a thread without one ("no rollout found for thread id …"), and the TUI resumes its thread each time its connection comes back. The session's front now gives each thread the TUI starts its rollout at once: it appends one item of type `other` (`thread/inject_items`), which Codex keeps out of the model's input and out of the thread's history. The thread gets no name or preview and stays out of the thread list until a message is sent, as before.
