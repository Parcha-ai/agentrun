---
packages: @parcha/agentrun-computer
kind: fix
---
The isolation probe's socket search (the `isolation.vendor-agent` conformance case) now bounds each root's walk by time, 12 s, instead of 50,000 entries, and walks the roots at once, so the whole search ends within about 12 s and one large root can't leave another unsearched. On Freestyle's VM the case failed as unproven, though the fence held: `/opt/freestyle` holds 62,127 entries and no socket, `find` walks it whole in 2.25 s cold (0.18 s warm), and the walk of `/opt` stopped at 50,000 entries. A root that runs past its 12 s is still named as not searched whole: "<root>: the walk stopped at its 12 s budget after N entries (most under ...)".
