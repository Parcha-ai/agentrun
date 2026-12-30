---
packages: @parcha/agentrun, @parcha/agentrun-serve
kind: feature
---
`agentrun pi` draws an assistant's answer in place while the model writes it, using pi's own assistant message view. Before, only the working indicator showed until the message finished. Update both the server and the command line: with one of them older, an answer appears once it is finished, as before. Thinking and tool inputs are not streamed, the end of what is written so far is held back until it can be redacted, and pieces are cleared on retry, stop, or reconnect.
