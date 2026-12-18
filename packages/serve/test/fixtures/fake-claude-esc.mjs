#!/usr/bin/env node
// A stand-in for the Claude Code CLI under a pane's terminal host whose person presses Esc (pane-loop.test.mjs): one
// streamed Messages request through the pane's model proxy (ANTHROPIC_BASE_URL, its ANTHROPIC_AUTH_TOKEN as a bearer),
// left once the answer's thinking began, as an Esc during the model's reasoning leaves it. Its screen says the status
// and every event it read before it left. It runs until it is signalled.
const base = process.env.ANTHROPIC_BASE_URL;
const token = process.env.ANTHROPIC_AUTH_TOKEN ?? "";
const model = process.env.ANTHROPIC_MODEL ?? "";
process.stdout.write(`START ${base ? "proxy" : "none"}\r\n`);
process.on("unhandledRejection", (e) => process.stdout.write(`FAILED ${e?.cause?.code ?? e?.message ?? e}\r\n`));

const esc = new AbortController();
const res = await fetch(`${base}/v1/messages`, {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "anthropic-version": "2023-06-01" },
  body: JSON.stringify({ model, max_tokens: 8192, stream: true, thinking: { type: "enabled", budget_tokens: 2048 }, messages: [{ role: "user", content: "Write a long essay." }] }),
  signal: esc.signal,
});
const reader = res.body.getReader();
const decoder = new TextDecoder();
let read = "";
while (!/"type":"thinking"/.test(read)) {
  const { value, done } = await reader.read();
  if (done) break;
  read += decoder.decode(value, { stream: true });
}
esc.abort();
const events = [...read.matchAll(/^event: (\S+)$/gm)].map((m) => m[1]).join(",");
process.stdout.write(`STOPPED ${res.status} ${events}\r\n`);
for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"]) process.on(signal, () => process.exit(0));
setInterval(() => undefined, 1 << 30);
