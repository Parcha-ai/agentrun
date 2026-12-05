// What serve's web tools answer and log through the web package's classifier step, held byte for byte to
// fixtures/web-judge-pins.golden.json: web_search with Jev ranking, failing or off; web_fetch as a model calls it (a
// part, an objective, an objective beside offset and max_chars, a blank objective) with Jev on, failing or off; and
// web_fetch as a workflow's call node calls it (the most of a part by default). Each case runs on a fresh run
// environment, so on a Web of its own. Jev and Parallel are the fakes, the page the fake network's; nothing leaves the
// machine. Each runs inside a call on a fresh run ledger, as a run's tool call does. A string longer than 500 characters
// is held as its length and sha256. WRITE_GOLDEN=1 writes the fixture from what the cases answer.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { CANARY as JEV_KEY } from "./fixtures/faux-jev-web.mjs";
import { CANARY as PARALLEL_KEY } from "./fixtures/faux-parallel.mjs";
import { toolLedger } from "./support.mjs";
import { TOOL_VALUE } from "../dist/result.js";

const { searchFor } = await import("../dist/web-search.js");
const { webFetchTool } = await import("../dist/web-fetch.js");
const { TOOLS } = await import("../dist/tools.js");
const { TOOL_PLANE_ENV } = await import("../dist/tool-plane.js");
const { bookedIn } = await import("../dist/paid-calls.js");

const GOLDEN = new URL("./fixtures/web-judge-pins.golden.json", import.meta.url);
const LONG = "http://public.example/long.txt";
const OBJECTIVE = "which paragraph names the long notes";

/** A run's tool environment under --faux: Parallel searching, the guarded direct fetch reading, with `more` laid over. */
const runEnv = (more = {}) => ({
  AGENTRUN_SERVE_FAUX: "1",
  AGENTRUN_SERVE_FAUX_PARALLEL: new URL("./fixtures/faux-parallel.mjs", import.meta.url).pathname,
  AGENTRUN_SERVE_FAUX_JEV: new URL("./fixtures/faux-jev-web.mjs", import.meta.url).pathname,
  AGENTRUN_SERVE_FAUX_WEB: new URL("./fixtures/faux-web.mjs", import.meta.url).pathname,
  PARALLEL_API_KEY: PARALLEL_KEY,
  [TOOL_PLANE_ENV]: JSON.stringify({ web_search: "parallel", web_fetch: "direct" }),
  ...more,
});
const JEV = { TYPESAFE_API_KEY: JEV_KEY };

/** What `fn` gave and the web_receipt lines the server wrote meanwhile. */
async function withReceipts(fn) {
  const lines = [];
  const write = process.stderr.write;
  process.stderr.write = (chunk, ...rest) => (lines.push(String(chunk)), typeof rest.at(-1) === "function" && rest.at(-1)(), true);
  try {
    return { answer: await fn(), receipts: lines.join("").split("\n").filter((line) => line.includes("event=web_receipt")).map((line) => line.replace(/^.*?event=web_receipt/, "event=web_receipt")) };
  } finally {
    process.stderr.write = write;
  }
}

/** `name` set to `value` in this process's environment while `fn` runs (deleted when undefined). */
async function withProcessEnv(name, value, fn) {
  const before = process.env[name];
  if (value === undefined) delete process.env[name]; else process.env[name] = value;
  try {
    return await fn();
  } finally {
    if (before === undefined) delete process.env[name]; else process.env[name] = before;
  }
}

const search = (env, args) => searchFor(env, args);
const modelFetch = async (env, args) => (await webFetchTool(env).execute(args, {}, {})).details[TOOL_VALUE];
const nodeFetch = (env, args) => TOOLS.web_fetch.effect(args, { signal: AbortSignal.timeout(20_000), env, work: process.cwd() });

/** Each case: its name, the Jev it runs with ("on", "failing" or "off"), and the call. */
const CASES = [
  ["web_search, Jev ranking", "on", (env) => search(env, { objective: "Where Widgets, Inc. is registered", queries: ["widgets delaware"], n: 4 })],
  ["web_search, Jev failing", "failing", (env) => search(env, { objective: "Where Widgets, Inc. is registered", queries: ["widgets delaware"], n: 4 })],
  ["web_search, no Jev", "off", (env) => search(env, { objective: "Where Widgets, Inc. is registered", queries: ["widgets delaware"], n: 4 })],
  ["web_fetch, a part, Jev on", "on", (env) => modelFetch(env, { url: LONG, offset: 100, max_chars: 300 })],
  ["web_fetch, the first part, Jev on", "on", (env) => modelFetch(env, { url: LONG })],
  ["web_fetch, an objective, Jev on", "on", (env) => modelFetch(env, { url: LONG, objective: OBJECTIVE })],
  ["web_fetch, an objective beside offset and max_chars, Jev on", "on", (env) => modelFetch(env, { url: LONG, objective: OBJECTIVE, offset: 100, max_chars: 300 })],
  ["web_fetch, a blank objective, Jev on", "on", (env) => modelFetch(env, { url: LONG, objective: "   ", max_chars: 300 })],
  ["web_fetch, an objective beside max_chars, Jev failing", "failing", (env) => modelFetch(env, { url: LONG, objective: OBJECTIVE, max_chars: 300 })],
  ["web_fetch, an objective beside offset and max_chars, no Jev", "off", (env) => modelFetch(env, { url: LONG, objective: OBJECTIVE, offset: 100, max_chars: 300 })],
  ["web_fetch, a refused URL, Jev on", "on", (env) => modelFetch(env, { url: "http://evil.example/", objective: OBJECTIVE })],
  ["call node, an objective, Jev on", "on", (env) => nodeFetch(env, { url: LONG, objective: OBJECTIVE })],
  ["call node, an objective, no Jev", "off", (env) => nodeFetch(env, { url: LONG, objective: OBJECTIVE })],
  ["call node, a part, Jev on", "on", (env) => nodeFetch(env, { url: LONG, offset: 40_000 })],
  ["call node, an objective beside an offset it may not read, Jev on", "on", (env) => nodeFetch(env, { url: LONG, objective: OBJECTIVE, offset: -1 })],
];

/** `value` with each string longer than 500 characters as its length and sha256. */
const held = (value) => JSON.parse(JSON.stringify(value, (_, v) => (typeof v === "string" && v.length > 500 ? `${v.length} chars, sha256 ${createHash("sha256").update(v).digest("hex")}` : v)));

async function run() {
  const out = {};
  for (const [name, jev, call] of CASES) {
    const env = runEnv(jev === "off" ? {} : JEV);
    const ledger = await toolLedger();
    const paid = { admit: (request) => ledger.admit(request), settle: (id, usd, options) => ledger.settle(id, usd, options) };
    const got = await withProcessEnv("AGENTRUN_TEST_FAUX_JEV_STATUS", jev === "failing" ? "503" : undefined, () => withReceipts(() => bookedIn({ call: "pin-call", paid }, () => call(env))));
    out[name] = held(got);
  }
  return out;
}

test("serve's web tools answer and log as fixtures/web-judge-pins.golden.json holds, case by case", async () => {
  const got = await run();
  if (process.env.WRITE_GOLDEN === "1") writeFileSync(GOLDEN, `${JSON.stringify(got, null, 1)}\n`);
  const golden = JSON.parse(readFileSync(GOLDEN, "utf8"));
  assert.deepEqual(Object.keys(got), Object.keys(golden));
  for (const name of Object.keys(golden)) assert.deepEqual(got[name], golden[name], name);
});
