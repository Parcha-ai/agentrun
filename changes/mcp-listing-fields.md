---
packages: @parcha/agentrun-serve
kind: fix
---
An MCP server's whole tool listing is checked for the headers it was sent. The check runs off the request path and has 20 s to finish; a listing whose check takes longer is refused (424 upstream_failed), and the save can be tried again. A tool over 512 KiB is not checked: it is left out of the listing, and a save that grants it is refused.
