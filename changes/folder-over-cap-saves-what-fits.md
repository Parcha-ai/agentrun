---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: feature
---
A synced folder over its cap (20,000 entries or 2 GiB) saves what fits. What was saved before stays and comes first, then new files and folders, the smallest first. A folder is saved whole or left whole, but where one part holds more than half of it, such as a project's dependencies, that part alone is left out. What a sync leaves out goes by count and size, never by a name. While something is left out nothing is deleted from the saved copy, and the saved copy stays under the cap, so the run's next computer starts with it.

The command's answer says what is not saved, by folder with its entries and size, and what to do; the run's own note says how many entries. A `files.write` of a path that is left out fails with code `limit`. Past 100,000 entries a sync saves nothing and fails with `limit`; the command's answer and the run's note say that files may be missing.
