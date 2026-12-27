---
packages: @parcha/agentrun-serve
kind: fix
---
The run page tries a failed read again by itself. A server that was back but could not answer yet left "The server hit a problem" on the page after everything had loaded, and a timeline whose read had failed stood still until the page was reloaded. The page now reads the run and its timeline again, no sooner than the server asks, and the error goes once the read that failed goes well. An error from something you did stays until you act again.
