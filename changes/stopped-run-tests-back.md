---
packages: repo
kind: ci
---
Three skipped tests of stopped and reopened runs in `packages/serve` run again: a run the server stopped mid-turn goes on at the next start, and a follow-up that ends showing nothing never answers with an earlier turn's text. A fourth, a message to a stopped run on a host whose memory never holds its harness, stays skipped.
