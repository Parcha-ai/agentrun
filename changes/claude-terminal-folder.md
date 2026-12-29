---
packages: @parcha/agentrun
kind: fix
---
`agentrun claude` shows the run's folder, `/workspace`, in the terminal's header on a slow disk too. The header could keep the name of a temporary folder on your own machine for the whole session.
