---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: fix
---
An E2B sandbox is made as a sandbox. E2B's provider makes a desktop unless its options say otherwise, and the sandbox configuration passed none, so every E2B sandbox started the X display and was checked as a desktop. Each E2B configuration now passes the kind it builds (`linux` for a sandbox, `desktop` for a desktop), as boxd's, Fly's and Agent37's do.
