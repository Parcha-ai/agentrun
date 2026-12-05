// What serve's web_search answers and logs through each search provider a run's plane can name, held byte for byte to
// fixtures/web-search-pins.golden.json: Parallel and Firecrawl on their keys, keyless Firecrawl, keyless Firecrawl out
// of quota with keyless Exa behind it, keyless Exa rate-limited behind it, and a call stopped before any provider was
// asked. Each case runs on a fresh run environment (so on a Web of its own), with no keyless hold from a case before it,
// inside a call on a fresh run ledger, as a run's tool call does. Every provider is a fake; nothing leaves the machine.
// WRITE_GOLDEN=1 writes the fixture from what the cases answer.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { CANARY as FIRECRAWL_KEY } from "./fixtures/faux-firecrawl-keyed.mjs";
import { CANARY as PARALLEL_KEY } from "./fixtures/faux-parallel.mjs";
import { firecrawlServer, refusal } from "./fixtures/fake-firecrawl.mjs";
import { resetFauxExa } from "./fixtures/faux-exa.mjs";
import { toolLedger } from "./support.mjs";

const { searchFor } = await import("../dist/web-search.js");
const { TOOL_PLANE_ENV } = await import("../dist/tool-plane.js");
const { bookedIn } = await import("../dist/paid-calls.js");
const { FAUX_FIRECRAWL_ENV, FAUX_FIRECRAWL_KEYED_ENV } = await import("../dist/web-run.js");
const { forgetHolds } = await import("../dist/web-holds.js");

const GOLDEN = new URL("./fixtures/web-search-pins.golden.json", import.meta.url);
const fixture = (name) => new URL(`./fixtures/${name}`, import.meta.url).pathname;
const ARGS = { objective: "Where Widgets, Inc. is registered", queries: ["widgets delaware"], n: 3 };

/** A run's tool environment under --faux, its plane naming `search` for web_search, with `more` laid over. */
const runEnv = (search, more = {}) => ({ AGENTRUN_SERVE_FAUX: "1", [TOOL_PLANE_ENV]: JSON.stringify({ web_search: search }), ...more });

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

const stopped = () => {
  const stop = new AbortController();
  stop.abort();
  return stop.signal;
};

test("serve's web_search answers and logs as fixtures/web-search-pins.golden.json holds, provider by provider", async (t) => {
  const answering = await firecrawlServer(t);
  const outOfQuota = await firecrawlServer(t, () => refusal("KEYLESS_QUOTA_EXHAUSTED"));
  const exa = { AGENTRUN_SERVE_FAUX_EXA: fixture("faux-exa.mjs") };
  /** Each case: its name, the env, the keyless Exa fake's mode, and the call's signal. */
  const cases = [
    ["Parallel on its key", runEnv("parallel", { AGENTRUN_SERVE_FAUX_PARALLEL: fixture("faux-parallel.mjs"), PARALLEL_API_KEY: PARALLEL_KEY })],
    ["Parallel on its key, the call stopped before it was asked", runEnv("parallel", { AGENTRUN_SERVE_FAUX_PARALLEL: fixture("faux-parallel.mjs"), PARALLEL_API_KEY: PARALLEL_KEY }), undefined, stopped],
    ["Firecrawl on its key", runEnv("firecrawl", { [FAUX_FIRECRAWL_KEYED_ENV]: fixture("faux-firecrawl-keyed.mjs"), FIRECRAWL_API_KEY: FIRECRAWL_KEY })],
    ["keyless Firecrawl", runEnv("firecrawl-keyless", { [FAUX_FIRECRAWL_ENV]: answering.url, ...exa }), "ok"],
    ["keyless Firecrawl out of quota, keyless Exa behind it", runEnv("firecrawl-keyless", { [FAUX_FIRECRAWL_ENV]: outOfQuota.url, ...exa }), "ok"],
    ["keyless Firecrawl out of quota, keyless Exa behind it rate-limited", runEnv("firecrawl-keyless", { [FAUX_FIRECRAWL_ENV]: outOfQuota.url, ...exa }), "limited"],
  ];
  const got = {};
  for (const [name, env, exaMode, signal] of cases) {
    forgetHolds();
    resetFauxExa();
    const ledger = await toolLedger();
    const paid = { admit: (request) => ledger.admit(request), settle: (id, usd, options) => ledger.settle(id, usd, options) };
    got[name] = await withProcessEnv("AGENTRUN_TEST_FAUX_EXA", exaMode, () => withReceipts(() => bookedIn({ call: "pin-call", paid }, () => searchFor(env, ARGS, signal?.()))));
  }
  if (process.env.WRITE_GOLDEN === "1") writeFileSync(GOLDEN, `${JSON.stringify(got, null, 1)}\n`);
  const golden = JSON.parse(readFileSync(GOLDEN, "utf8"));
  assert.deepEqual(Object.keys(got), Object.keys(golden));
  for (const name of Object.keys(golden)) assert.deepEqual(got[name], golden[name], name);
});
