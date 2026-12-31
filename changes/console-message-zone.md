---
packages: @parcha/agentrun-serve
kind: feature
---
The console sends the browser’s named time zone when you start a run, send a message or reply to a question on a server that supports it. UTC, its aliases and fixed GMT zones are left out. The agent can use your local day to interpret words like “today”. Race judges omit the zone because the console generates their prompts.
