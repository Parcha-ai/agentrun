---
packages: @parcha/pi-browser
kind: fix
---
When a click opens a new tab, the browser tools wait up to 3 seconds for its page to arrive before they name its address and go on, so a tab on a slow server is no longer read as empty.
