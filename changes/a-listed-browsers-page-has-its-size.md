---
packages: @parcha/agentrun-computer
kind: fix
---
In the image of a browser that reaches only the hosts it is given, `window` is now the size of the page, in the tab the browser starts with and in every tab made after it. Before, Chromium's own bars came off the height (1280x720 gave a page of 1280x633, and of 1280x577 in the first tab), and no page was narrower than 500 pixels. A start that can't give the page its size fails and says why.
