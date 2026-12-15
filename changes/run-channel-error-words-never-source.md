---
packages: @parcha/agentrun-serve
kind: fix
---
An error that crosses between a run's process and the server no longer carries a value's code in its words. Its message crosses only when it is text: a string as it is, a number, boolean or bigint as written, and anything else as `(not text)`. Before, a message that was a function crossed as the function's source, and an object's `toString` ran to say it. A thrown value that is not an Error is said the same way, so a thrown object or a revoked Proxy now reads `(not text)` where it read its `toString`. An error's stack crosses only beside a name and a message that are text, since V8 writes the stack's first line from them when it is first read. An answer that cannot be cloned fails its call in fixed words (`a value in it cannot be cloned`) instead of the clone error's, which can quote the value. A call's or a post's own clone error stays with its sender in V8's words, as before.
