---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: fix
---
Start your server before calling `computers_port`. The relay now checks for a listening TCP socket before opening or reopening a tunnel. If the server stops later, the relay names the refused port in its HTTP 502 response.
