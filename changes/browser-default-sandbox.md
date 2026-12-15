---
packages: @parcha/agentrun-serve
kind: feature
---
The browser on by default now reaches an agent whose place is a sandbox too: its runs get `browser` at their start unless the agent sets it to deny (`tool_settings.browser.permission: "deny"`), as a runner agent's do. Before, a sandbox agent got it only by naming it, and its runs' record said "browser is given to an agent in a sandbox place only when it names it".
