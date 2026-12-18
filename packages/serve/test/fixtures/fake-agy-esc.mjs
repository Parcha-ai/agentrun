#!/usr/bin/env node
// A stand-in for agy (Antigravity's CLI) under a pane's terminal host whose person presses Esc (pane-loop.test.mjs): its
// first turn on Gemini's API through the pane's model proxy is left once the answer's first piece came, as an Esc leaves
// it; then, once FAKE_AGY_AGAIN's file is there, it asks a second turn whole. Its screen says each step. It runs until it
// is signalled.
import { existsSync } from "node:fs";

const base = process.env.GOOGLE_GEMINI_BASE_URL;
const key = process.env.GEMINI_API_KEY ?? "";
const model = process.env.FAKE_AGY_MODEL ?? "gemini-4-neon";
const again = process.env.FAKE_AGY_AGAIN;
const url = `${base}/v1beta/models/${model}:streamGenerateContent?alt=sse`;
const body = (text) => JSON.stringify({ contents: [{ role: "user", parts: [{ text }] }], generationConfig: { maxOutputTokens: 1024, thinkingConfig: { thinkingLevel: "LOW" } } });
const headers = { "content-type": "application/json", "x-goog-api-key": key };
process.stdout.write(`START ${base ? "proxy" : "none"}\r\n`);
process.on("unhandledRejection", (e) => process.stdout.write(`FAILED ${e?.cause?.code ?? e?.message ?? e}\r\n`));

const esc = new AbortController();
const res = await fetch(url, { method: "POST", headers, body: body("Write a long essay."), signal: esc.signal });
const reader = res.body.getReader();
const { value } = await reader.read();
esc.abort();
process.stdout.write(`STOPPED ${res.status} ${value ? value.length : 0}\r\n`);

while (again && !existsSync(again)) await new Promise((resolve) => setTimeout(resolve, 50));
const second = await fetch(url, { method: "POST", headers, body: body("Say two.") });
const said = await second.text();
const words = [...said.matchAll(/"text":"([^"]*)"/g)].map((m) => m[1]).join("");
process.stdout.write(`ASKED AGAIN ${second.status} ${words || said.slice(0, 300).replace(/\s+/g, " ")}\r\n`);
setInterval(() => undefined, 1 << 30);
process.on("SIGTERM", () => process.exit(0));
process.on("SIGHUP", () => process.exit(0));
