// A paused workflow run outlives its server. A map of four documents, two at a time (each drawn by pdf_pages, then
// judged on the faux Jev), is paused while its first two decisions are in flight: those finish and are kept, the run
// parks, and the server goes down, stopped or killed. A new server on the same data reads the run paused and runs
// nothing of it; resumed there, it completes with as many calls and decisions as a run never paused, none sent twice.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { pdfPrograms, skipIfMissing } from "../../../scripts/test-program.mjs";
import { flowAgent, follow, scratch, serve, withEnv } from "./support.mjs";

const { RUNNER_LEASE_MS, RUNNER_POLL_MS } = await import("../dist/runner/runner.js");

/** A fake's key: a stand-in it never checks, held in a name so no key literal sits beside a key variable. */
const STAND_IN = "faux-test-placeholder";
const FAUX_DECISIONS = new URL("../scripts/dwf-smoke/faux-decisions.mjs", import.meta.url).pathname;
const FAUX_MODEL = new URL("./fixtures/faux-model.mjs", import.meta.url).pathname;
const CLI = new URL("../dist/cli.js", import.meta.url).pathname;
const KEYS = ["TYPESAFE_API_KEY", "OPENROUTER_API_KEY", "PARALLEL_API_KEY", "AGENTRUN_FAUX_SYSTEM_ONE_CALLS", "AGENTRUN_FAUX_SYSTEM_ONE_DELAY_MS", "AGENTRUN_SMOKE_DECISION_HOLD", "AGENTRUN_SMOKE_DECISION_CALLS"];
/** Long enough for the runner to hand the pause to the run's task before the held decisions are let go, on a loaded
 *  machine too: the CLI's runner polls its commands every 500 ms, and a decision let go answers in about 300 ms, so the
 *  pause must be there first. Nothing says when it got there. */
const DELIVERED_MS = 5000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Each document's first page drawn, then judged by the faux Jev. */
const flow = {
  v: 2, name: "judged",
  schemas: {
    In: { type: "object", required: ["documents"], properties: { documents: { type: "array", items: { type: "string" } } } },
    Pages: { type: "object", required: ["pages", "text"], properties: { pages: { type: "array" }, text: { type: "string" } } },
    Verdict: { type: "object", additionalProperties: false, required: ["valid"], properties: { valid: { type: "boolean", description: "Does `text` read as a whole document?" } } },
    Out: { type: "array" },
  },
  input: { schemaId: "In" },
  output: { schemaId: "Out", path: "verdicts" },
  root: { node: "map", label: "each", itemsPath: "documents", as: "verdicts", resultPath: "verdict", maxConcurrency: 2, body: { node: "chain", steps: [
    { node: "call", label: "pages", via: "tool", tool: "pdf_pages", args: { path: "{item}", maxPages: 1, dpi: 40 }, out: "Pages", as: "pages", deadline_s: 120 },
    // On the page's text alone: a request with an image goes as a multipart form, whose JSON the faux's hold does not read.
    { node: "judge", label: "check", state: { text: "{pages.text}" }, out: "Verdict", as: "verdict" },
  ] } },
};
const NAMES = ["a", "b", "c", "d"];

/** A scratch with the four documents (a's and b's decisions wait while the hold file exists; FAUX_YES pins every verdict
 *  to a confident yes), the hold file, the faux's environment, and a count of the decisions the faux was asked. */
async function fixture() {
  const dir = await scratch();
  const docs = join(dir, "docs");
  await mkdir(docs);
  for (const name of NAMES) {
    const file = join(docs, `${name}.pdf`), ps = `${file}.ps`;
    const title = `Document ${name} FAUX_YES${name === "a" || name === "b" ? " FAUX_HOLD" : ""}`;
    await writeFile(ps, `%!PS\n/Helvetica findfont 20 scalefont setfont\n72 700 moveto (${title}) show\nshowpage\n`);
    execFileSync("gs", ["-q", "-dSAFER", "-dBATCH", "-dNOPAUSE", "-sDEVICE=pdfwrite", `-sOutputFile=${file}`, ps]);
  }
  const hold = join(dir, "hold");
  await writeFile(hold, "");
  const calls = join(dir, "calls.jsonl");
  const env = { TYPESAFE_API_KEY: STAND_IN, AGENTRUN_SMOKE_DECISION_HOLD: hold, AGENTRUN_SMOKE_DECISION_CALLS: calls, AGENTRUN_FAUX_SYSTEM_ONE_DELAY_MS: "300" };
  const asked = async () => (await readFile(calls, "utf8").catch(() => "")).split("\n").filter(Boolean).length;
  return { dir, docs, hold, env, asked, data: join(dir, "agents") };
}

const INPUT = { documents: NAMES.map((name) => `${name}.pdf`) };
const graphOf = async (api, id) => {
  const answer = await api("GET", `/runs/${id}/graph`);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return answer.body;
};
/** What a run cost: its calls, its decisions and their price, from its graph. */
const counts = (graph) => ({ effects: graph.totals.effects, decisions: graph.totals.decisions, cost_usd: graph.totals.cost_usd });

/** Run `id` paused while a's and b's decisions are held in flight; they are let go, and the run parks on c's call. */
async function pauseMidMap(api, id, hold) {
  for (const end = Date.now() + 60_000; ; ) {
    const page = (await api("GET", `/runs/${id}/timeline`)).body;
    if (page.in_flight?.filter((held) => held.name === "decision").length === 2) break;
    if (Date.now() >= end) {
      const run = (await api("GET", `/runs/${id}`)).body;
      assert.fail(`a's and b's decisions are in flight within a minute: ${JSON.stringify({ in_flight: page.in_flight, status: run.status, error: run.error ?? null, summary: run.summary ?? null })}`);
    }
    await sleep(100);
  }
  assert.equal((await api("POST", `/runs/${id}/pause`)).status, 200);
  await sleep(DELIVERED_MS);
  // Held all along: the pause waits for them, and the run reads working until they end.
  const waiting = (await api("GET", `/runs/${id}/timeline`)).body.in_flight ?? [];
  assert.equal(waiting.filter((held) => held.name === "decision").length, 2, `a's and b's decisions are still held: ${JSON.stringify(waiting)}`);
  assert.equal((await api("GET", `/runs/${id}`)).body.status, "working");
  await rm(hold);
  let graph;
  for (const end = Date.now() + 120_000; ; ) {
    graph = await graphOf(api, id);
    if (graph.run.status === "paused" && graph.decisions.every((d) => d.status === "answered") && graph.effects.every((e) => e.status !== "working")) break;
    assert.ok(Date.now() < end, `the run parks within two minutes: ${graph.run.status}`);
    await sleep(100);
  }
  return graph;
}

/** On the next server: the run reads paused and stands still until `standUntil` (ms since the epoch), at least 1.5 s,
 *  then resumed it completes. Its counts, with the faux's. */
async function readsPausedThenResumes(api, id, asked, standUntil = 0) {
  assert.equal((await api("GET", `/runs/${id}`)).body.status, "paused", "the run still reads paused after the restart");
  await sleep(Math.max(1500, standUntil - Date.now()));
  const standing = await graphOf(api, id);
  assert.deepEqual([standing.run.status, counts(standing).effects, counts(standing).decisions, await asked()], ["paused", 2, 2, 2], "nothing of it runs while it is paused");
  assert.equal((await api("POST", `/runs/${id}/resume`)).status, 200);
  await follow(api, id, ["completed", "failed", "stopped", "escalated"], { deadlineMs: 180_000 });
  const run = (await api("GET", `/runs/${id}`)).body;
  const graph = await graphOf(api, id);
  assert.equal(run.status, "completed", JSON.stringify({ status: run.status, error: run.error ?? null, summary: run.summary ?? null }));
  assert.deepEqual(graph.nodes["/root"].items.map((item) => item.status), NAMES.map(() => "done"));
  assert.deepEqual(graph.decisions.map((d) => d.status), NAMES.map(() => "answered"));
  assert.equal(await asked(), NAMES.length, "each decision was asked once, across the restart");
  return counts(graph);
}

/** A run never paused, on `api`: its counts, and how many decisions the faux was asked for it. */
async function control(api, asked) {
  const before = await asked();
  const id = (await api("POST", "/agents/judged/runs", { input: INPUT })).body.run_id;
  await follow(api, id, ["completed", "failed", "stopped", "escalated"], { deadlineMs: 120_000 });
  assert.equal((await api("GET", `/runs/${id}`)).body.status, "completed");
  return { ...counts(await graphOf(api, id)), asked: (await asked()) - before };
}

test("a workflow run paused mid-map, its server stopped and a new one started on its data: it reads paused, and resumed it completes, nothing sent twice", { timeout: 420_000 }, async (t) => {
  if (skipIfMissing(pdfPrograms, t)) return;
  const { docs, hold, env, asked, data } = await fixture();
  withEnv(t, env, KEYS);
  const first = await serve(t, { data, documents: docs, fauxJev: FAUX_DECISIONS });
  assert.equal((await first.api("POST", "/agents", flowAgent("judged", flow, { tools: ["pdf_pages"] }))).status, 201);
  const id = (await first.api("POST", "/agents/judged/runs", { input: INPUT })).body.run_id;
  const parked = await pauseMidMap(first.api, id, hold);
  // The park: the two decisions in flight finished and were kept, c's call was never admitted, and the claim is let go.
  assert.deepEqual([counts(parked).effects, counts(parked).decisions, await asked()], [2, 2, 2]);
  for (const end = Date.now() + 30_000; (await first.store.runs.get(id))?.runner !== null; ) {
    assert.ok(Date.now() < end, "the run's claim is let go within 30 s");
    await sleep(100);
  }
  await first.stop();
  const next = await serve(t, { data, documents: docs, fauxJev: FAUX_DECISIONS });
  const resumed = await readsPausedThenResumes(next.api, id, asked);
  const never = await control(next.api, asked);
  assert.deepEqual(resumed, { effects: never.effects, decisions: never.decisions, cost_usd: never.cost_usd }, "the paused run's calls, decisions and cost are a never-paused run's");
  assert.equal(never.asked, NAMES.length);
});

/** A server and its runner as the CLI starts them, on `data`: its API, and a kill. */
async function cli(t, { data, docs, env }) {
  const token = randomBytes(24).toString("hex");
  const child = spawn(process.execPath, [CLI, "--data", data, "--port", "0", "--faux", FAUX_MODEL, "--faux-jev", FAUX_DECISIONS, "--documents", docs, "--drain-timeout", "2s"], {
    env: { PATH: process.env.PATH ?? "", HOME: join(data, ".."), TMPDIR: process.env.TMPDIR ?? "/tmp", AGENTRUN_BOXES: "none", AGENTRUN_TELEMETRY: "0", AGENTRUN_TOKEN: token, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  });
  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (out += chunk));
  for (let i = 0; !/AGENTRUN_BASE_URL=\S+/.test(out); i++) {
    assert.ok(i < 600 && child.exitCode === null, `the server printed its banner: ${out}`);
    await sleep(100);
  }
  const base = /AGENTRUN_BASE_URL=(\S+)/.exec(out)[1];
  const api = async (method, path, body) => {
    const response = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() };
  };
  const kill = async () => { child.kill("SIGKILL"); await exited; };
  return { api, kill, output: () => out };
}

test("a workflow run paused mid-map whose server is killed: a new server on its data reads it paused, and resumed it completes, nothing sent twice", { timeout: 420_000 }, async (t) => {
  if (skipIfMissing(pdfPrograms, t)) return;
  const { docs, hold, env, asked, data } = await fixture();
  const first = await cli(t, { data, docs, env });
  const made = await first.api("POST", "/agents", flowAgent("judged", flow, { tools: ["pdf_pages"] }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const id = (await first.api("POST", "/agents/judged/runs", { input: INPUT })).body.run_id;
  const parked = await pauseMidMap(first.api, id, hold);
  assert.deepEqual([counts(parked).effects, counts(parked).decisions, await asked()], [2, 2, 2]);
  // Killed where it stands: no stop, no drain, nothing closed. Its claim on the run may outlive the saved pause (a kill
  // between the two writes): the run stands until that claim has lapsed and the new runner has polled once more, so a
  // paused run it would wrongly take up once free is seen running.
  await first.kill();
  const lapsed = Date.now() + RUNNER_LEASE_MS + RUNNER_POLL_MS + 1000;
  const next = await cli(t, { data, docs, env });
  const resumed = await readsPausedThenResumes(next.api, id, asked, lapsed);
  const never = await control(next.api, asked);
  assert.deepEqual(resumed, { effects: never.effects, decisions: never.decisions, cost_usd: never.cost_usd }, "the paused run's calls, decisions and cost are a never-paused run's");
});
