---
packages: @parcha/agentrun-serve
kind: feature
---
`agentrun-serve --faux-jev MODULE` (with `--faux` only) gives a workflow run's Jev the fetch from the module's default export, so judge, pick, sift, route and ask nodes on a faux server ask a fake TypeSafe API and send nothing to the network. Before, a server the CLI started had no way to hand a run this fake: its judge nodes sent `TYPESAFE_API_KEY` to TypeSafe. The console's end-to-end harness now starts its servers with the tests' fake by default.
