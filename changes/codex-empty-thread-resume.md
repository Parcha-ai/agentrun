---
packages: @parcha/agentrun-serve
kind: fix
---
EXPERIMENTAL (a Codex pane): a TUI whose connection comes back on a conversation with no message in it goes on in a fresh conversation. Before, the TUI paused it ("This conversation is unavailable … input is paused") until it was relaunched. The TUI resumes its conversation each time its connection comes back, after a network drop or a server restart. Codex refuses to resume a thread that has no message yet ("no rollout found for thread id …"), since it has nothing on disk to resume from. The session's front now answers that refusal with a thread started with the same settings the TUI started the first one with, including its folder and tools. It answers the TUI's next request, for the thread's turns, which Codex also refuses for a thread with no message yet, with no turns. Nothing is lost: the conversation was empty. Any other resume, answered or refused, passes as it did.
