---
packages: @parcha/agentrun-serve
kind: fix
---
A value the run channel cannot carry (a cycle, or a promise inside it) now fails only the call, answer or post that held it, never the process. Before, such an answer was encoded outside the channel's guard: the throw went unhandled, which exits a runner (and every run on it) or a run's own process. Now that call is rejected with a `TypeError` ("an answer cannot cross to the other process: ..."), in the same words as an answer that cannot serialize, and the channel goes on. An error that cannot be encoded crosses as its name and message. A thrown value that cannot even be inspected (a revoked `Proxy`, or one whose `getPrototypeOf` trap throws) fails its call the same way.

A thrown error past the channel's frame (a long message, or a large field such as a command's output) or one that cannot serialize (a message that is a function) used to be dropped, and its caller waited for ever. Its call now fails in fixed words: `FrameTooLarge` ("an error of N bytes is past the channel's ...") or `TypeError` ("an error cannot cross to the other process: a value in it cannot be cloned").

A call whose arguments cannot be encoded is rejected as before and now leaves no call waiting. `post` throws such arguments to its caller, and now also arguments past the frame or that cannot serialize, which it used to drop, so a journal stage that cannot cross fails. The new `tryPost` skips them instead. The run's process's live-state poll, its log lines, its trace and a handed signal's abort use it, as none has a caller to tell. An abort whose reason cannot be carried (one that cannot be encoded, or past the frame) still aborts the other side's signal, with the reason "the abort's reason cannot cross to the other process".

A call, post or answer that does not cross now lets go of the functions, objects and signals it had already handed, with each signal's abort listener. Before, they were kept until the channel closed.
