---
packages: @parcha/agentrun-serve
kind: fix
---
A runner that stops now keeps the run's computer before it copies the run's folder a last time, so the next runner takes the same computer back even when that copy never finished. A runner that stops while it saves the whole folder out of such a computer keeps it again for the one after it.
