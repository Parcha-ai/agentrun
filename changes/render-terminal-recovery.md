---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: fix
---
The janitor can release Render sandboxes left by terminal runs when their vendor names identify the server that created them. Updated runners still handle legacy names during normal cleanup. Older runners leave the new names to the vendor timeout until upgraded.
