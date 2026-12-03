#!/usr/bin/env node
// A stand-in for `codex exec-server --listen stdio` (pane-loop.test.mjs): answers each JSON-RPC request on stdin.
import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.id !== undefined && message.method) process.stdout.write(`${JSON.stringify({ id: message.id, result: { sessionId: "exec-1", method: message.method } })}\n`);
}
