#!/usr/bin/env node
// A stand-in for agy (Antigravity's CLI) under a pane's terminal host that asks its model (pane-loop.test.mjs): at its
// start, two turns on Gemini's API through the pane's model proxy (GOOGLE_GEMINI_BASE_URL, its GEMINI_API_KEY as
// `x-goog-api-key`, as agy sends it), the model the path names given as FAKE_AGY_MODEL (agy's wire id). Its screen says
// each answer's status and text. It runs until it is signalled.
const base = process.env.GOOGLE_GEMINI_BASE_URL;
const key = process.env.GEMINI_API_KEY ?? "";
const model = process.env.FAKE_AGY_MODEL ?? "gemini-4-neon";
const ask = async (text) => {
  const res = await fetch(`${base}/v1beta/models/${model}:streamGenerateContent?alt=sse`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({ contents: [{ role: "user", parts: [{ text }] }], generationConfig: { maxOutputTokens: 1024, thinkingConfig: { thinkingLevel: "LOW" } } }),
  });
  const body = await res.text();
  const said = [...body.matchAll(/"text":"([^"]*)"/g)].map((m) => m[1]).join("");
  return `${res.status} ${said || body.slice(0, 300).replace(/\s+/g, " ")}`;
};
process.stdout.write(`START ${base ? "proxy" : "none"}\r\n`);
process.on("unhandledRejection", (e) => process.stdout.write(`FAILED ${e?.cause?.code ?? e?.message ?? e}\r\n`));
const first = await ask("Say one.");
process.stdout.write(`ASKED ${first}\r\n`);
if (process.env.FAKE_AGY_REQUESTS !== "1") {
  const second = await ask("Say two.");
  process.stdout.write(`ASKED AGAIN ${second}\r\n`);
}
setInterval(() => undefined, 1 << 30);
process.on("SIGTERM", () => process.exit(0));
process.on("SIGHUP", () => process.exit(0));
