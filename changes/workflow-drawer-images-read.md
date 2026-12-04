---
packages: @parcha/agentrun-serve
kind: fix
---
The console's node drawer reads a workflow run's page images (the pages a decision saw, the pages a tool rendered, and the zoomed page) through its own client, as it reads everything else, and draws each from the bytes it got. Before, it put the file's server URL in an `<img src>`, which carries no bearer token or workspace header, so a console that signs its requests another way than the session cookie showed broken images. While a page loads its place says so, and a page that could not be read names its file and why. A provider's own http(s) image URL is still drawn as it is.
