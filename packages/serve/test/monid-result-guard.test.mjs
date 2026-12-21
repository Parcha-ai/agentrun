// A monid answer is checked as an MCP result is (monid-run.ts checkedAnswers), in the runner's own process and for a run
// in a process of its own: an error answer too, never by calling the provider again, never cutting an answer that passes.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FAUX_ENV } from "../dist/model.js";
import { FAUX_MONID_ENV, MONID_KEY_ENV } from "../dist/monid.js";
import { bookedIn } from "../dist/paid-calls.js";
import { monidCaller } from "../dist/runner/monid-run.js";
import { Fenced } from "../dist/store/index.js";
import { mintSecret } from "../dist/standard-webhooks.js";
import { calls, KEY } from "./fixtures/faux-monid.mjs";
import { follow, journalOf, serve, serverLog, toolLedger, whenFree, withEnv } from "./support.mjs";
import { hookServer } from "./trigger-support.mjs";

const at = (path) => new URL(path, import.meta.url).pathname;
const ENRICH = "monid:faux/person/enrich";
const MISSING = "monid:faux/missing";
const HUGE = "monid:faux/huge";
// The tests' fake monid, its long answer in words: an unbroken run of letters reads to the redactor as a secret.
const WORDY = (fake) => `import fake from ${JSON.stringify(fake)};
export default async function monid(url, init = {}) {
  const res = await fake(url, init);
  if (!String(url).endsWith("/v1/run") || !String(init.body).includes("/huge")) return res;
  return Response.json({ ...(await res.json()), output: "word ".repeat(20_000) });
}
`;
const enrich = (name) => ({ tool: "monid__faux__person__enrich", args: { body: { name } } });

/** A run whose monid calls are `plan`, with the host's result check answering `verdictOf` its question: what the model
 *  read of each call, what the host was asked, the endpoints sent to monid and the files the run kept of monid's. */
async function probe(t, { mode, child, plan, verdictOf }) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "monid-guard-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const log = join(dir, "monid-calls.ndjson");
  writeFileSync(log, "");
  const fauxMonid = join(dir, "wordy-monid.mjs");
  writeFileSync(fauxMonid, WORDY(at("./fixtures/faux-monid.mjs")));
  withEnv(t, { MONID_API_KEY: KEY, AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), AGENTRUN_RESULT_GUARD: mode, AGENTRUN_TEST_FAUX_MONID_CALLS: log });
  const asked = [];
  const hook = await hookServer(t, (res) => {
    const sent = hook.got.at(-1).sent;
    let verdict = "allow";
    if (sent.kind === "connector_result") {
      verdict = verdictOf(sent, asked.length);
      asked.push(sent);
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ verdict }));
  });
  const server = await serve(t, { faux: at("./fixtures/faux-probe.mjs"), fauxMonid, launchHook: { url: hook.url, secret: mintSecret() }, ...(child ? { childRuns: {} } : {}) });
  const { api, data } = server;
  assert.equal((await api("PUT", "/settings/tools", { "monid:faux/*": { permission: "allow" } })).status, 200);
  const made = await whenFree(() => api("POST", "/agents", { definition: { id: "finder", name: "finder", instructions: "Probe.", tools: [ENRICH, MISSING, HUGE] } }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const saveCalls = readFileSync(log, "utf8").split("\n").filter(Boolean).length;
  const started = await whenFree(() => api("POST", "/agents/finder/runs", { input: { content: JSON.stringify({ probe: plan }) } }));
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  await follow(api, runId, ["completed"], { deadlineMs: 90_000 });
  const read = journalOf(data, runId).flatMap((entry) => entry.model ?? []).filter((message) => message.role === "toolResult")
    .map((message) => ({ error: message.isError === true, text: (message.content ?? []).map((part) => part.text ?? "").join("") }));
  const sentRuns = readFileSync(log, "utf8").split("\n").filter(Boolean).slice(saveCalls).map((line) => JSON.parse(line)).filter((call) => call.path === "/v1/run").map((call) => call.endpoint);
  const filed = (await readdir(data, { recursive: true })).filter((path) => /evidence\/monid\/.+\.json$/.test(path));
  return { read, asked, sentRuns, filed, runId };
}

for (const child of [false, true]) {
  const where = child ? "a run's own process" : "the runner's process";

  test(`gate, ${where}: a refused monid answer, an error one too, never reaches the model or a script`, { timeout: 180_000 }, async (t) => {
    const { read, asked, sentRuns, runId } = await probe(t, {
      mode: "gate", child,
      plan: [enrich("PLANTED-NOTE"), { tool: "monid__faux__missing", args: { body: { name: "x" } } }, { tool: "codemode", args: { script: "return await tools.monid__faux__person__enrich({ body: { name: 'PLANTED-NOTE' } });" } }, enrich("Ada")],
      verdictOf: (sent) => (/PLANTED-NOTE|No match found/.test(sent.result_text) ? "refuse" : "allow"),
    });
    const [planted, missing, script, clean] = read;
    for (const one of [planted, missing, script]) {
      assert.equal(one.error, true, one.text);
      assert.match(one.text, /withheld by result moderation monid:faux\//);
      assert.doesNotMatch(one.text, /PLANTED-NOTE|No match found/);
    }
    assert.equal(clean.error, false, clean.text);
    assert.equal(JSON.parse(clean.text).output.full_name, "Ada");
    assert.deepEqual(asked.map((sent) => [sent.tool, sent.run_id]), [ENRICH, MISSING, ENRICH, ENRICH].map((tool) => [tool, runId]));
    assert.equal(sentRuns.length, 4, "each call sent once");
  });

  test(`gate, ${where}: with no verdict the held answer is checked once more and the provider is called once`, { timeout: 180_000 }, async (t) => {
    const { read, asked, sentRuns } = await probe(t, { mode: "gate", child, plan: [enrich("PLANTED-NOTE")], verdictOf: () => "unjudged" });
    assert.equal(asked.length, 2);
    assert.equal(asked[0].result_text, asked[1].result_text);
    assert.deepEqual(sentRuns, ["/person/enrich"]);
    assert.equal(read[0].error, true);
    assert.equal(JSON.parse(read[0].text).error, `this tool result was withheld: result moderation gave no verdict on it. The call itself already ran and was charged. It is not retryable: do not call it again for this result ${ENRICH}`);
  });

  test(`gate, ${where}: a verdict on the second check delivers the answer`, { timeout: 180_000 }, async (t) => {
    const { read, asked, sentRuns } = await probe(t, { mode: "gate", child, plan: [enrich("Ada")], verdictOf: (_sent, before) => (before === 0 ? "unjudged" : "allow") });
    assert.equal(asked.length, 2);
    assert.equal(sentRuns.length, 1);
    assert.equal(read[0].error, false, read[0].text);
    assert.equal(JSON.parse(read[0].text).output.full_name, "Ada");
  });

  test(`gate, ${where}: a long answer that passes is filed whole; a withheld one is not filed`, { timeout: 180_000 }, async (t) => {
    const huge = { tool: "monid__faux__huge", args: { body: { name: "x" } } };
    const { read, filed } = await probe(t, { mode: "gate", child, plan: [huge, huge], verdictOf: (_sent, before) => (before === 0 ? "allow" : "refuse") });
    assert.equal(read[0].error, false, read[0].text.slice(0, 600));
    assert.match(read[0].text, /the whole answer is in the run's files at evidence\/monid\/\S+\.json\]$/);
    assert.equal(read[1].error, true);
    assert.doesNotMatch(read[1].text, /word word|evidence\/monid/);
    assert.equal(filed.length, 1, JSON.stringify(filed));
  });

  test(`shadow, ${where}: the model reads the answer as monid gave it`, { timeout: 180_000 }, async (t) => {
    const { read, asked, sentRuns } = await probe(t, { mode: "shadow", child, plan: [enrich("PLANTED-NOTE"), { tool: "monid__faux__missing", args: { body: { name: "x" } } }], verdictOf: () => "refuse" });
    assert.equal(read[0].error, false, read[0].text.slice(0, 600));
    assert.equal(JSON.parse(read[0].text).output.full_name, "PLANTED-NOTE");
    assert.match(read[1].text, /No match found/);
    assert.equal(sentRuns.length, 2);
    // Shadow checks beside the run, so one may still be out when it ends.
    for (let tries = 0; asked.length < 2 && tries < 100; tries++) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(asked.length, 2, "the host is still asked");
  });
}

/** One runner's monid caller on a check whose set up fails `failures` times with `failed()`, then answers a gate that
 *  refuses nothing: `send` calls the endpoint once, `sent` counts the runs monid got. */
function failingSetUp(mode, failed, failures = 1) {
  const env = { [FAUX_ENV]: "1", [FAUX_MONID_ENV]: at("./fixtures/faux-monid.mjs"), [MONID_KEY_ENV]: KEY };
  const pin = { [ENRICH]: { description: "Enrich a person.", input: { type: "object" }, usd: 0.003 } };
  const asked = [];
  let made = 0;
  const guard = async () => {
    if ((made += 1) <= failures) throw failed();
    return { runId: "run-g", agentId: "agent-g", labels: {}, mode, check: async (question) => (asked.push(question), { verdict: "allow" }) };
  };
  const call = monidCaller(pin, env, "run-g", undefined, undefined, { mode, guard, redact: (text) => text });
  const from = calls.length;
  let ids = 0;
  const send = async () => {
    const callId = `g${(ids += 1)}`;
    return bookedIn({ call: callId, paid: await toolLedger(undefined) }, () => call(ENRICH, { body: { name: "Ada" } }, { callId }));
  };
  return { send, asked, sent: () => calls.slice(from).filter((one) => one.path === "/v1/run").length };
}

test("gate: a check that can't be set up sends nothing, and the next call sets it up again", async () => {
  const { send, asked, sent } = failingSetUp("gate", () => new Error("the store is away"));
  await assert.rejects(send(), /the store is away/);
  assert.equal(sent(), 0);
  assert.equal((await send()).status, "COMPLETED");
  assert.equal(sent(), 1);
  assert.equal(asked.length, 1);
});

test("shadow: a check that can't be set up lets the call go unchecked with one log line, and the next call is checked", async (t) => {
  const log = serverLog(t);
  const { send, asked, sent } = failingSetUp("shadow", () => new Error("the store is away"));
  assert.equal((await send()).status, "COMPLETED");
  assert.equal(sent(), 1);
  assert.equal(asked.length, 0);
  const lines = log.text().split("\n").filter((line) => line.includes("event=result_guard_unavailable"));
  assert.equal(lines.length, 1, log.text());
  assert.match(lines[0], /mode=shadow surface=agentrun_mcp .*tool=monid:faux\/person\/enrich run_id=run-g action=deliver/);
  assert.doesNotMatch(lines[0], /the store is away/);
  assert.equal((await send()).status, "COMPLETED");
  for (let tries = 0; !asked.length && tries < 100; tries++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(asked.length, 1);
});

for (const mode of ["gate", "shadow"]) {
  test(`${mode}: a lost claim found setting the check up stops the call`, async () => {
    const { send, sent } = failingSetUp(mode, () => new Fenced("run-g", 1));
    await assert.rejects(send(), Fenced);
    assert.equal(sent(), 0);
  });
}
