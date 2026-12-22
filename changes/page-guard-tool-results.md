---
packages: @parcha/agentrun-web, @parcha/agentrun-serve
kind: fix
---
The result check now asks a different injection question about an MCP tool result than about a web page: whether the text tries to make the reader act against the person it works for. Instructions that belong to the result's own subject, such as a project's rules or a list of allowed actions, are no longer meant to count. It can miss a hostile line written as one of those rules. Web pages and web tool reads are asked as before.
