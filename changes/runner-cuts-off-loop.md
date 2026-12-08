---
packages: @parcha/agentrun-serve
kind: fix
---
A runner no longer loses every run it holds when one run hands it megabytes of text. The runner cut each text a run handed it (a journal write, a running tool's arguments for the live view, a log line, an error, a summary, a span) for the secrets it holds on its own event loop, the loop that also renews every claim it holds. A cut runs at about 2 to 4 s a megabyte, so a run that handed it several megabytes at once held that loop for about 30 s: every claim the runner held ran out unrenewed, each of those runs was handed to another runner, and the run that wrote the page froze that one too when it got there, until it failed as lost too often. Now:

- A journal write whose text is more than 16,384 characters in all is cut in a worker thread, by the same redactors made again from their values, and written as the cut made inline would write it. A write the worker does not cut within 120 s, or fails to cut, is refused (`RunCutUnserved`): nothing of it is written, cut or uncut. A smaller write is cut inline, as before. A commit's cut of what the run carried is made the same way.
- A running tool's arguments whose text (strings and property names) is more than 16,384 characters in all are not shown in the live view while the call runs: they read `[arguments: N bytes of text, not shown while the call runs]`. Their size is counted; nothing of them is read for the cut. The call's journal record holds them, cut, once it ends. A running tool's id and name are cut no further than their first 1,024 characters.
- A log line, a run's error event message, its summary and its failure message show their first 16,384 characters, cut, and then `[N bytes in all; the rest is not shown]`. Only that head (and as much past it as the widest form of a held value) is read for the cut, so a secret across the bound is still cut. The rest is never shown or written.
- A span's name is cut as a head of 64 characters. Content a span keeps is held to 65,536 characters before it is cut (was 1,048,576), and an agent's instructions keep their newest parts within that bound.

Everything below each bound is cut whole, as before. Nothing past a bound is shown or stored uncut: it is either cut in the worker or dropped for a note of its size.
