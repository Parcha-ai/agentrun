---
packages: repo
kind: ci
---
The tests of every bundled template read the templates folder rather than hand-kept name lists: a new package is listed, applied, exported and evaluated with no list to edit, and each decision-workflow package's example runs in the shared test as it lands. Which packages run unattended stays an explicit list. The decision packages' test helpers move to `test/template-decision-support.mjs` (the table fake gains Parallel and per-model rows, and a fake network for web_fetch), and certificate-check's outcome test moves to its own file. The export round trip applies the agentic templates alone.
