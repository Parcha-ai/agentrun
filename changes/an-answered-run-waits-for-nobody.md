---
packages: @parcha/agentrun-serve
kind: fix
---
A run whose person has answered waits for nobody from the answer on, not once a runner has taken it: an approval allowed or declined, a cap raised, a question answered. It reads at work, a trigger's, a wake's or a team's message is no longer skipped for a person, and a lead's list says the worker is working.
  A person's message then goes in as to any run at work: it is no `answer`, and declines only a call that still waits for its own approval. An answer the runner refuses counts as none, and the run waits again. An answer a stop overtakes counts as none too: the run is stopped.
  A message written behind a raise is read once a request of the resumed run fits the cap. A raise that is refused, or too small for the next step, parks the run again with the message unread, and a later raise resumes it. Where a stop overtakes the raise, the message behind it is still unread, so as any such message it opens the stopped run again, which pauses at its cap with nothing spent.
  A lead's list says a worker is working where it waits for nobody and either is at work with no runner on it, or sleeps until a time of its own with a message written to it.
