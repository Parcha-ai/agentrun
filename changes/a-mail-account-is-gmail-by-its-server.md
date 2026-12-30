---
packages: @parcha/agentrun-serve
kind: fix
---
A mail account counts as Gmail where it connects to Gmail's own server, `imap.gmail.com`, when a run's reply to the person who wrote first is checked. An account at any other server is read as every other provider is: such a reply asks like one to any new address.
