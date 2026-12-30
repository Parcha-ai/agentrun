---
packages: @parcha/agentrun-serve
kind: fix
---
A fal job submitted through fal's MCP server at a known price, and answered only after its run moved to another runner or ended its turn, is lowered to what fal charged for it, once, as the runner that submitted it would have booked it. Before, it stayed at the amount held for it. It is never raised above that amount. A job that says nothing of its cost, and one whose price is unknown, are booked as before. So is a job held at the most its size or length could cost, unless fal states a cost or refused its input: its output alone does not lower it on another runner.
