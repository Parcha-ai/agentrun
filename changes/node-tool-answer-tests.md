---
packages: repo
kind: ci
---
Two tests now show that a workflow model node's tool answers and thrown errors are cut by the run's redactor: `web_fetch` reads a page that repeats a held value, or throws an error with one in it, and neither the node's model nor the run's records get the value. The Postgres checks now also run the serve test files that import a store helper with single quotes. Nine files were left out before, among them `store-usage-metadata.test.mjs`, whose two Postgres-only tests ran nowhere.
