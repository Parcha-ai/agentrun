---
packages: @parcha/agentrun-serve
kind: fix
---
An agy pane run's timeline names agy's sandbox tool calls as pi's pane does. agy names a call of the session's own sandbox server `mcp_agentrun_files_bash`, and the timeline showed it as "Mcp agentrun files bash · Using tool: mcp_agentrun_files_bash". Those tools are pi's own (read, write, edit and bash), so the call is now named `bash` (or `read`, `write`, `edit`) and drawn the same way: "Shell · Ran `echo hi`". A call of any other server keeps agy's name.
