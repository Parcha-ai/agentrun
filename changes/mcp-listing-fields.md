---
packages: @parcha/agentrun-serve
kind: fix
---
An MCP server's whole tool listing is checked for the headers it was sent. A listing of 8 KiB or less is checked at once. A larger one is checked off the request path, in one worker that takes workspaces' checks in turns by the worker's time, the workspace whose checks have taken the least of it first, so one workspace's slow listings delay another workspace's saves by at most the one check the worker holds. A check runs for at most 20 s, and less when the listing has less than that left of its 30 s, its wait for the worker included; a listing whose check does not finish in time is refused (424 upstream_failed), and the save can be tried again. A workspace has at most 8 checks waiting or running, and one more is refused the same way. A tool over 512 KiB is not checked: it is left out of the listing, and a save that grants it is refused. Info and instructions over 512 KiB refuse the listing.
