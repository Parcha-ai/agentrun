---
packages: @parcha/agentrun-serve
kind: fix
---
When a computer's provider or the run's Archil disk fails, the run and its tool results now say so in serve's words, never the provider's. The provider's text can carry a host path, a vendor's JSON or a key-shaped string. Each failure is sorted into one of five classes, and each class has one sentence that names the provider and what to do:
- key refused: "Docker refused its key. Check the Docker key in Settings."
- quota or billing: "E2B says the account is out of quota or credit. Check the E2B account's plan and billing, then try again."
- provider down or unreachable: "Modal couldn't be reached. Try again, or pick another place in Settings."
- machine refused or gone: "Docker refused the sandbox, or no longer has it. Try again, and a new one starts."
- anything else: "Archil answered with an error. The server log has the details."

The provider's own words go to one runner log line, `run <id> <site>: <class>: <words>`, with secrets cut from it. This covers a run that fails at its claim, a sandbox lost mid-run (the cut call, a new one's failed start, the run's end past the bound, a call outside a tool call), and an Archil disk's failures as the agent's file tools, its exec and the console's run-file routes read them. The class comes from the error's code or HTTP status first, and from its text only where neither says anything. A tool's own output, such as a shell's stderr or a file read's error about the agent's own path, passes as it is. A path that is not on the run's disk now reads `"<path>" is not there (<call>)`, without Archil's own text after it.

A create its provider refuses for capacity keeps the server's capacity words, and its log line is cut of secrets too. Any other failed create, which kept the provider's words before, now reads its class's sentence and stays `run_failed`, not retryable. A write to an Archil folder another client holds keeps its hold words, Archil's status and code in them; Archil's own message, which names the disk's keys, goes to the runner log line (`run <id> files: held: ...`). A write or an append to a link an exec made reads serve's words alone, as a 404 does. A recursive remove whose refused file is no hold reads its class's sentence. A Mode 2 start whose mount credential Archil refuses, at the mint or at the listing of the disk's token users before it, fails with code `computer_unavailable` in Archil's class sentence, and Archil's words go to a `claim-disk` log line. Before, the start's error carried Archil's words and no code.
