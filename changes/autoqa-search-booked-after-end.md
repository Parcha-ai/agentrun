---
packages: repo
kind: ci
---
The pane autoqa's `web_search/booked` check (`scripts/autoqa/panes`) now reads the run's `cost.tools_usd` after the run has ended, in the `stop` scenario. Before, it read it right after the search, while the run was still at work, when the server answers `null` by contract, so the check failed on every run. It now takes the search's provider from the journaled result and passes $0 for a keyless provider (`firecrawl-keyless`, `exa-keyless`). A paid provider still needs a price above $0, and `null` after the end still fails. If the run never ends, the check is skipped and says why.
