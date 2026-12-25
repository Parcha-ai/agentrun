---
packages: @parcha/agentrun-serve
kind: fix
---
In the console, a run's report links its sources. A field that is an `http` or `https` address and nothing else is a link that opens in a new tab, a workflow output's `sources` list included. A citation such as `[S1]` in the report's text goes to that source: an entry of the report's `sources`, or the line of a Markdown report's own list that starts with its id and holds a link (`[S1]: https://…` included, which was read as a Markdown link definition and not shown). An answer that repeats itself is drawn once: a workflow's answer that is its output written as JSON, and a report the record under it carries again word for word.
