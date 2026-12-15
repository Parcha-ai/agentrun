// Experiment only (not committed): a run in its own process whose model calls a tool with deep arguments.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ended, scratchDir, started } from "./run-death-support.mjs";
import { serve } from "./support.mjs";

const depths = (process.env.DEPTHS ?? "1500,1800,2500,3500,5000").split(",").map(Number);
for (const depth of depths) {
  test(`depth ${depth}`, { timeout: 150_000 }, async (t) => {
    const dir = scratchDir(`deep-${depth}-`);
    const file = join(dir, "model.mjs");
    writeFileSync(file, `
const textOf = (m) => (typeof m?.content === "string" ? m.content : (m?.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join(""));
export default function reply(context, faux) {
  const last = context.messages.at(-1);
  const results = context.messages.filter((m) => m.role === "toolResult").length;
  if (last?.role === "toolResult" && results >= 2) return faux.message("Done: " + textOf(last).slice(0, 300));
  if (last?.role === "toolResult") return faux.message(faux.toolCall("write", { path: "second.txt", content: "next call" }), { stopReason: "toolUse" });
  let deep = 1; for (let i = 0; i < ${depth}; i++) deep = { a: deep };
  return faux.message(faux.toolCall("write", { path: "note.txt", content: "x", extra: deep }), { stopReason: "toolUse" });
}
`);
    const lines = [];
    const own = process.env.OWN !== "0";
    const server = await serve(t, { faux: file, ...(own ? { childRuns: { log: (line) => void lines.push(line) } } : {}) });
    const runId = await started(server.api, `deep-${depth}`);
    const view = await ended(server.api, runId, 120_000);
    const msgs = (await server.api("GET", `/runs/${runId}/messages`)).body;
    console.log(JSON.stringify({ depth, status: view.status, error: view.error ?? view.result?.error ?? null, final: view.result?.final_answer?.slice(0, 400) ?? null }));
    console.log("LOG", lines.join("\n").slice(-3000));
    console.log("MSGS", JSON.stringify(msgs).slice(0, 1500));
  });
}
