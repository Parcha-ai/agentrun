#!/usr/bin/env node
// A stand-in for the Claude Code CLI under a pane's terminal host that asks its model (pane-loop.test.mjs): at its start,
// one streamed Messages request through the pane's model proxy (ANTHROPIC_BASE_URL, its ANTHROPIC_AUTH_TOKEN as a
// bearer, as Claude Code sends it) on the model it was given (ANTHROPIC_MODEL). Its screen says the answer's status and
// text. It runs until it is signalled.
const base = process.env.ANTHROPIC_BASE_URL;
const token = process.env.ANTHROPIC_AUTH_TOKEN ?? "";
const model = process.env.ANTHROPIC_MODEL ?? "";
const ask = async (text) => {
  const res = await fetch(`${base}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model, max_tokens: 1024, stream: true, messages: [{ role: "user", content: text }] }),
  });
  const body = await res.text();
  const said = [...body.matchAll(/"text":"([^"]*)"/g)].map((m) => m[1]).join("");
  return `${res.status} ${said || body.slice(0, 300).replace(/\s+/g, " ")}`;
};
process.stdout.write(`START ${base ? "proxy" : "none"}\r\n`);
process.on("unhandledRejection", (e) => process.stdout.write(`FAILED ${e?.cause?.code ?? e?.message ?? e}\r\n`));
process.stdout.write(`ASKED ${await ask("Say done.")}\r\n`);
for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"]) process.on(signal, () => process.exit(0));
setInterval(() => undefined, 1 << 30);
