#!/usr/bin/env node
// A stand-in for `codex exec-server --listen stdio` (pane-loop.test.mjs): answers each JSON-RPC request on stdin. A
// `process/start` of `printenv NAME` runs as exec-server would run it with the frame's `env`: the variable's value as the
// process's output, then its exit (0, or 1 where the environment has no such variable) and its close.
import { createInterface } from "node:readline";
const send = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`);
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.id !== undefined && message.method) send({ id: message.id, result: { sessionId: "exec-1", method: message.method } });
  const { processId, argv, env } = message.method === "process/start" ? message.params : {};
  if (argv?.[0] !== "printenv") continue;
  const value = env?.[argv[1]];
  if (value !== undefined) send({ method: "process/output", params: { processId, seq: 1, stream: "stdout", chunk: Buffer.from(`${value}\n`).toString("base64") } });
  send({ method: "process/exited", params: { processId, exitCode: value === undefined ? 1 : 0 } });
  send({ method: "process/closed", params: { processId } });
}
