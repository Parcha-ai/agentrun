---
packages: @parcha/pi-browser
kind: fix
---
A `scroll` action on a slow page waits for the page's own timers before it says where it ended and whether the page grew, so more content the page asks for a moment later is counted.
