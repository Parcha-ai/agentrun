// What the tests of a run's process dying under its runner share (run-child-death.test.mjs,
// run-child-death-fleet.test.mjs): a scripted faux model that dies in the run's own process, and a run's start and end
// read through the API.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { agent, whenFree } from "./support.mjs";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const scratch = [];
after(() => Promise.all(scratch.map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 5 }))));
/** A scratch directory under TMPDIR, removed at the file's end. */
export const scratchDir = (prefix) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), prefix));
  scratch.push(dir);
  return dir;
};

/** A faux model that writes one line per call to `calls` (its process, the last message's role and tool) and, at the
 *  turn's step `at` ("first": the opening ask; "result": once the write tool's result is in), does `death` while fewer
 *  than `times` of its processes have done it (counted by files in `marks`): "kill" SIGKILLs itself, "term" SIGTERMs
 *  itself (a machine's stop, as a rollout's drain sends it) with its handlers dropped first, as one that lands before
 *  the run's process sets them would (run-child.ts ignoredStops: once set, it runs on through one), "exit" exits 7,
 *  "stop" SIGSTOPs itself. Else it asks for one write, then answers with what the write's result said. With `armed`, no
 *  process dies until the test says how many more may (arm(n)): `times` is then read from a file at each call. */
export function model(dir, { death, at, times, armed = false }) {
  const file = join(dir, "model.mjs");
  const calls = join(dir, "calls.jsonl");
  const marks = join(dir, "marks");
  const cap = join(dir, "armed");
  if (armed) writeFileSync(cap, "0");
  const limit = armed ? `Number(readFileSync(${JSON.stringify(cap)}, "utf8"))` : String(times);
  writeFileSync(file, `import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
const textOf = (m) => (typeof m?.content === "string" ? m.content : (m?.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join(""));
export default function reply(context, faux) {
  const last = context.messages.at(-1);
  appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ pid: process.pid, role: last?.role, tool: last?.toolName ?? null, results: context.messages.filter((m) => m.role === "toolResult").length }) + "\\n");
  const step = last?.role === "toolResult" ? "result" : "first";
  mkdirSync(${JSON.stringify(marks)}, { recursive: true });
  if (step === ${JSON.stringify(at)} && readdirSync(${JSON.stringify(marks)}).length < ${limit}) {
    writeFileSync(${JSON.stringify(marks)} + "/" + process.pid, "");
    if (${JSON.stringify(death)} === "kill") process.kill(process.pid, "SIGKILL");
    if (${JSON.stringify(death)} === "term") (process.removeAllListeners("SIGTERM"), process.kill(process.pid, "SIGTERM"));
    if (${JSON.stringify(death)} === "exit") process.exit(7);
    if (${JSON.stringify(death)} === "stop") process.kill(process.pid, "SIGSTOP");
  }
  if (step === "result") return faux.message("Wrote it: " + textOf(last));
  return faux.message(faux.toolCall("write", { path: "note.txt", content: "written once" }), { stopReason: "toolUse" });
}
`);
  const rows = () => {
    try {
      return readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  };
  const marked = () => {
    try {
      return readdirSync(marks).map(Number);
    } catch {
      return [];
    }
  };
  /** Lets `n` more processes die (an armed model's), past those that did. */
  const arm = (n) => writeFileSync(cap, String(marked().length + n));
  return { file, rows, marked, arm };
}

/** The run's view once it ended (completed, failed or cancelled), read every 200 ms up to `deadlineMs`. */
export async function ended(api, runId, deadlineMs = 90_000) {
  let view;
  for (const end = Date.now() + deadlineMs; !["completed", "failed", "cancelled"].includes((view = (await api("GET", `/runs/${runId}`)).body).status); await sleep(200)) {
    assert.ok(Date.now() < end, `the run never ended: ${JSON.stringify(view)}`);
  }
  return view;
}

/** Saves agent `id` (the write tool, no learning) and starts its run: the run's id. */
export async function started(api, id) {
  const made = await whenFree(() => api("POST", "/agents", agent(id, { tools: ["write"], learning: false })));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const run = await whenFree(() => api("POST", `/agents/${id}/runs`, { input: { content: "Write the note." } }));
  assert.equal(run.status, 202, JSON.stringify(run.body));
  return run.body.run_id;
}
