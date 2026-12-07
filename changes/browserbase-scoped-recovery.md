---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: fix
---
The computer janitor can recover Browserbase sessions left by terminal runs when the provider returns a matching project and server marker. Each browser provider uses its own recovery window.
