---
packages: repo
kind: ci
---
The package gate accepts six domutils advisories published 2026-12-22 (two high, four moderate) on the 3.2.2 copy that mailparser and node-html-parser bring, until 2027-01-05. They are fixed only in domutils 4.1.0, which no mailparser release takes yet, nor the node-html-parser 6 that node-html-markdown requires. AgentRun's email and page parsing call none of the affected functions. Without it, the consumer-install audit failed every pull request that changes a dependency.
