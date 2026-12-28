---
packages: @parcha/agentrun-serve
kind: fix
---
A long opencode conversation is summed up when it nears the model's window, and the task goes on. Before, OpenCode's summaries were off: late in a long turn, results were cut and then withheld, and the model worked on without them.
- The summary is written for the model and is never part of the answer. It is one more model request, held against the run's cap and booked at its own usage; a cap with no room for it ends the run in the cap's words.
- A summary the provider refuses, or that comes cut at the output limit or empty, is asked for once and ends the turn with an error that says so. One answered with a server error is tried again as often as any request. An unfinished summary is taken out before the next message, so nothing of the conversation is lost.
- A provider that goes on refusing for length ends the turn at the third refusal: two summaries at most are paid for on that account.
- A turn has one answer: when the answer itself fills the window, the summary waits for the next message.
