---
packages: @parcha/agentrun-serve
kind: fix
---
The console's workflow editor fits a 1280-wide window. Below the 2xl width (1536 px) the JSON and the graph take turns in one pane, the graph first, with a Graph / JSON switch in the pane's header (the JSON button carries the problem and warning counts, and picking a problem opens the JSON at it). The graph and the selected node's properties sit side by side from the xl width (1280 px), so both are in view without scrolling. At 2xl and wider the JSON, the graph and the properties show side by side, as before, with more of the width given to the graph. The graph no longer shrinks below 80% to fit its pane: a wider graph scrolls instead of shrinking to about half size.
