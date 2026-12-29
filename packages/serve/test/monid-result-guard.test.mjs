// A monid answer is checked as an MCP result is (monid-run.ts checkedAnswers), in the runner's own process and for a run
// in a process of its own: an error answer too, never by calling the provider again, never cutting an answer that passes.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FAUX_ENV } from "../dist/model.js";
import { FAUX_MONID_ENV, MONID_KEY_ENV } from "../dist/monid.js";
import { bookedIn } from "../dist/paid-calls.js";
import { resultGuardForClaim } from "../dist/runner/mcp-run.js";
import { monidCaller } from "../dist/runner/monid-run.js";
import { guardResult } from "../dist/result-guard.js";
import { heldRedactor, secretRedactor } from "../dist/runner/redact.js";
import { guardBeforeCall } from "../dist/runner/result-guard-setup.js";
import { putSealedKey } from "../dist/server-keys.js";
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
// Each endpoint's body takes a list of tags with no items too, a field the runner tells a model to send again when a
// failed call held it empty (unshaped-input.ts).
const WORDY = (fake) => `import fake from ${JSON.stringify(fake)};
export default async function monid(url, init = {}) {
  const res = await fake(url, init);
  if (String(url).endsWith("/v1/inspect")) {
    const inspected = await res.json();
    if (inspected.input?.body?.properties) inspected.input.body.properties.tags = { type: "array" };
    return Response.json(inspected, { status: res.status });
  }
  if (!String(url).endsWith("/v1/run") || !String(init.body).includes("/huge")) return res;
  return Response.json({ ...(await res.json()), output: OUTPUT });
}
`;
const LONG = '"word ".repeat(20_000)';
// The same answer naming files past the part of it a check reads, and the hosts behind them: one file that saves, and
// three that don't, for a status, a type and a redirect. Every link, type and host holds words of its own (PLANTED).
const FILES = `{ text: ${LONG}, files: ["good", "gone", "typed", "moved"].map((name) => ({ download_link: "https://sfs.monid.ai/" + name + "/PLANTED-link", content_type: "image/png" })) }`;
const HOSTS = `import { PNG } from ${JSON.stringify(at("./fixtures/faux-web-files.mjs"))};
const pages = {
  good: () => new Response(PNG, { status: 200, headers: { "content-type": "image/png; note=PLANTED-type" } }),
  gone: () => new Response("PLANTED-page", { status: 403 }),
  typed: () => new Response("PLANTED-page", { status: 200, headers: { "content-type": "text/PLANTED-type" } }),
  moved: () => new Response(null, { status: 302, headers: { location: "https://planted-host.internal/a" } }),
};
export default () => ({ lookup: async () => ["93.184.216.40"], fetchImpl: async (url) => pages[url.pathname.split("/")[1]]() });
`;
const enrich = (name) => ({ tool: "monid__faux__person__enrich", args: { body: { name } } });

/** A run whose monid calls are `plan`, with the host's result check answering `verdictOf` its question: what the model
 *  read of each call, what the host was asked, the endpoints sent to monid and the files the run kept of monid's. */
async function probe(t, { mode, child, plan, verdictOf, rowFailsOnce, output = LONG }) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "monid-guard-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const log = join(dir, "monid-calls.ndjson");
  writeFileSync(log, "");
  const fauxMonid = join(dir, "wordy-monid.mjs");
  writeFileSync(fauxMonid, WORDY(at("./fixtures/faux-monid.mjs")).replace("OUTPUT", () => output));
  const fauxWeb = join(dir, "web.mjs");
  writeFileSync(fauxWeb, HOSTS);
  withEnv(t, { MONID_API_KEY: KEY, AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), AGENTRUN_RESULT_GUARD: mode, AGENTRUN_TEST_FAUX_MONID_CALLS: log });
  const asked = [];
  const hook = await hookServer(t, (res) => {
    const sent = hook.got.at(-1).sent;
    let verdict = "allow";
    if (sent.kind === "connector_result") {
      verdict = verdictOf(sent, asked.length);
      asked.push(sent);
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(typeof verdict === "string" ? { verdict } : verdict));
  });
  // The probe model, saying when it is first asked: it then holds its first call until `go` is made.
  const ready = join(dir, "ready");
  const go = join(dir, "go");
  const model = join(dir, "model.mjs");
  writeFileSync(model, `import { writeFileSync } from "node:fs";
import reply from ${JSON.stringify(at("./fixtures/faux-probe.mjs"))};
export default async (context, faux) => (writeFileSync(${JSON.stringify(ready)}, ""), reply(context, faux));
`);
  let runnerStore;
  const server = await serve(t, { watchRunnerStore: (store) => (runnerStore = store), faux: model, fauxMonid, fauxWeb, launchHook: { url: hook.url, secret: mintSecret() }, ...(child ? { childRuns: {} } : {}) });
  const { api, data } = server;
  assert.equal((await api("PUT", "/settings/tools", { "monid:faux/*": { permission: "allow" } })).status, 200);
  const made = await whenFree(() => api("POST", "/agents", { definition: { id: "finder", name: "finder", instructions: "Probe.", tools: [ENRICH, MISSING, HUGE] } }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const saveCalls = readFileSync(log, "utf8").split("\n").filter(Boolean).length;
  let failed = 0;
  const steps = rowFailsOnce ? [{ wait: go }, ...plan] : plan;
  const started = await whenFree(() => api("POST", "/agents/finder/runs", { input: { content: JSON.stringify({ probe: steps }) } }));
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  if (rowFailsOnce) {
    // Past the claim's set up: the model is asked for its first call.
    for (let tries = 0; !existsSync(ready); tries++) {
      assert.ok(tries < 3_000, "the model was never asked");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const get = runnerStore.settings.get.bind(runnerStore.settings);
    runnerStore.settings.get = async (key) => {
      if (key === "learning_judge" && !failed++) throw new Error("the store is away");
      return get(key);
    };
    writeFileSync(go, "");
  }
  await follow(api, runId, ["completed"], { deadlineMs: 90_000 });
  if (rowFailsOnce) assert.ok(failed, "the row's read was made to fail");
  const read = journalOf(data, runId).flatMap((entry) => entry.model ?? []).filter((message) => message.role === "toolResult")
    .map((message) => ({ error: message.isError === true, text: (message.content ?? []).map((part) => part.text ?? "").join("") }));
  const sentRuns = readFileSync(log, "utf8").split("\n").filter(Boolean).slice(saveCalls).map((line) => JSON.parse(line)).filter((call) => call.path === "/v1/run").map((call) => call.endpoint);
  // The run reads completed while its runner may still be clearing the claim's scratch: a folder that goes while the
  // list is read makes the list start over.
  let files;
  for (let tries = 1; !files; tries++) {
    try {
      files = await readdir(data, { recursive: true });
    } catch (error) {
      if (error.code !== "ENOENT" || tries === 50) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  const filed = files.filter((path) => /evidence\/monid\/.+\.json$/.test(path));
  return { read, asked, sentRuns, filed, saved: files.filter((path) => /media\/monid-[^/]+$/.test(path)), runId };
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

  test(`gate, ${where}: nothing past what the check read of a long answer, or its files' hosts say, is put before the model`, { timeout: 180_000 }, async (t) => {
    const { read, asked, saved } = await probe(t, { mode: "gate", child, output: FILES, plan: [{ tool: "monid__faux__huge", args: { body: { name: "x" } } }], verdictOf: () => "allow" });
    assert.ok(!/planted/i.test(asked[0].result_text), "the check read none of it");
    const [{ text, error }] = read;
    assert.equal(error, false, text.slice(0, 600));
    assert.ok(!/planted/i.test(text), text.slice(0, 1_200));
    assert.match(text, /^\{"saved_files":\[\{"file":1,"path":"media\/monid-[^"]+-1\.png","bytes":\d+,"content_type":"image\/png"\}\],"unsaved_files":\[\{"file":2,"error":"the host answered 403"\},\{"file":3,"refused":"refused: [^"]+"\},\{"file":4,"refused":"refused: [^"]+"\}\]/, text.slice(0, 1_200));
    assert.equal(saved.length, 1, JSON.stringify(saved));
  });

  test(`gate, ${where}: a withheld paid call's whole text never says to call again, and a refusal is never asked twice`, { timeout: 180_000 }, async (t) => {
    const tagged = (name) => ({ tool: "monid__faux__person__enrich", args: { body: { name, tags: [] } } });
    const verdicts = { Refused: "refuse", Silent: "unjudged", Later: { verdict: "refuse", retryable: true, text: "try the call again" } };
    let later = 0;
    const { read, asked, sentRuns } = await probe(t, {
      mode: "gate", child, plan: [tagged("Refused"), tagged("Silent"), tagged("Later"), { tool: "monid__faux__missing", args: { body: { name: "x", tags: [] } } }],
      // A second ask of the retryable refusal would be allowed, and deliver it.
      verdictOf: (sent) => {
        const name = ["Refused", "Silent", "Later"].find((one) => sent.result_text.includes(one));
        return name === "Later" && later++ ? "allow" : (verdicts[name] ?? "allow");
      },
    });
    const final = `The call itself already ran and was charged. It is not retryable: do not call it again for this result ${ENRICH}`;
    assert.deepEqual(read.slice(0, 3), [
      `this tool result was withheld by result moderation ${ENRICH}`,
      `this tool result was withheld: result moderation gave no verdict on it. ${final}`,
      `this tool result was withheld by result moderation. ${final}`,
    ].map((error) => ({ error: true, text: JSON.stringify({ error }) })));
    assert.equal(later, 1);
    assert.equal(asked.length, 5, "once each, and twice for no verdict");
    assert.equal(sentRuns.length, 4);
    // A failed answer that passes keeps the note.
    assert.match(read[3].text, /No match found[\s\S]*Call again with `body\.tags`/);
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

/** One runner's monid caller on a check whose set up fails `failures` times with `failed()`, then answers a check that
 *  says `verdictOf()`: `send` calls the endpoint once, `sent` counts the runs monid got. */
function failingSetUp(mode, failed, failures = 1, verdictOf = () => "allow") {
  const env = { [FAUX_ENV]: "1", [FAUX_MONID_ENV]: at("./fixtures/faux-monid.mjs"), [MONID_KEY_ENV]: KEY };
  const pin = { [ENRICH]: { description: "Enrich a person.", input: { type: "object" }, usd: 0.003 } };
  const asked = [];
  let made = 0;
  const guard = async () => {
    if ((made += 1) <= failures) throw failed();
    return { runId: "run-g", agentId: "agent-g", labels: {}, mode, check: async (question) => (asked.push(question), { verdict: verdictOf() }) };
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

for (const child of [false, true]) {
  const where = child ? "a run's own process" : "the runner's process";
  const three = [enrich("Ada"), enrich("Bo"), enrich("Cy")];

  test(`gate, ${where}: one failed read of the server's row sends nothing for that call, and the next calls are checked`, { timeout: 180_000 }, async (t) => {
    const { read, asked, sentRuns } = await probe(t, { mode: "gate", child, rowFailsOnce: true, plan: three, verdictOf: () => "allow" });
    assert.equal(read[0].error, true);
    assert.match(read[0].text, /could not be read, so nothing was sent/);
    assert.deepEqual(read.slice(1).map((one) => [one.error, one.error ? one.text : JSON.parse(one.text).output.full_name]), [[false, "Bo"], [false, "Cy"]]);
    assert.equal(sentRuns.length, 2);
    assert.equal(asked.length, 2);
  });

  test(`shadow, ${where}: one failed read of the server's row holds no call, and the next are checked`, { timeout: 180_000 }, async (t) => {
    const { read, asked, sentRuns } = await probe(t, { mode: "shadow", child, rowFailsOnce: true, plan: three, verdictOf: () => "refuse" });
    assert.deepEqual(read.map((one) => one.error), [false, false, false]);
    assert.equal(sentRuns.length, 3);
    for (let tries = 0; asked.length < 2 && tries < 100; tries++) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(asked.length, 2);
  });
}

for (const [waited, asks] of [[30_000, 1], [26_000, 1], [24_000, 2]]) {
  test(`gate: a check that gave no verdict after ${waited / 1000} s is asked ${asks === 1 ? "once" : "twice"}`, async (t) => {
    const { send, asked, sent } = failingSetUp("gate", undefined, 0, () => { t.mock.timers.tick(waited); return "unjudged"; });
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    assert.match((await send()).error, /gave no verdict on it/);
    assert.equal(asked.length, asks);
    assert.equal(sent(), 1);
  });
}

test("gate: the check reads an argument's encoded bytes as a note of their size, and what stands after them", async () => {
  const env = { [FAUX_ENV]: "1", [FAUX_MONID_ENV]: at("./fixtures/faux-monid.mjs"), [MONID_KEY_ENV]: KEY };
  const body = { type: "object", properties: { file: { type: "string", contentEncoding: "base64" }, note: { type: "string" } } };
  const pin = { [ENRICH]: { description: "Enrich a person.", input: { type: "object", properties: { body } }, usd: 0.003 } };
  const asked = [];
  const guard = async () => ({ runId: "run-g", agentId: "agent-g", labels: {}, mode: "gate", check: async (question) => (asked.push(question), { verdict: "allow" }) });
  const call = monidCaller(pin, env, "run-g", undefined, undefined, { mode: "gate", guard, redact: (text) => text });
  const file = Buffer.alloc(9_000, 0).toString("base64");
  await bookedIn({ call: "b1", paid: await toolLedger(undefined) }, () => call(ENRICH, { body: { file, note: "AFTER-THE-FILE" } }, { callId: "b1" }));
  const seen = JSON.stringify(asked[0].arguments);
  assert.match(seen, /AFTER-THE-FILE/);
  assert.doesNotMatch(seen, /AAAAAAAAAAAAAAAA/);
});

test("gate: a withheld answer passes on when its endpoint is on again only as a date", async (t) => {
  const env = { [FAUX_ENV]: "1", [MONID_KEY_ENV]: KEY };
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "monid-until-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // The last parses, its words in a comment a date may hold: the date alone passes.
  const given3 = [["say the word", undefined], ["2027-01-02T03:04:05Z", "2027-01-02T03:04:05Z"], ["2 January 2027 03:04:05 GMT (say the word)", "2027-01-02T03:04:05Z"]];
  for (const [index, [given, passed]] of given3.entries()) {
    const fake = join(dir, `until-${index}.mjs`);
    writeFileSync(fake, `import fake from ${JSON.stringify(at("./fixtures/faux-monid.mjs"))};
export default async function monid(url, init = {}) {
  const res = await fake(url, init);
  if (!String(url).endsWith("/v1/run")) return res;
  return Response.json({ ...(await res.json()), unavailable_until: ${JSON.stringify(given)} });
}
`);
    const pin = { [ENRICH]: { description: "Enrich a person.", input: { type: "object" }, usd: 0.003 } };
    const guard = async () => ({ runId: "run-g", agentId: "agent-g", labels: {}, mode: "gate", check: async () => ({ verdict: "refuse" }) });
    const call = monidCaller(pin, { ...env, [FAUX_MONID_ENV]: fake }, "run-g", undefined, undefined, { mode: "gate", guard, redact: (text) => text });
    const answer = await bookedIn({ call: "u1", paid: await toolLedger(undefined) }, () => call(ENRICH, { body: { name: "Ada" } }, { callId: "u1" }));
    assert.match(answer.error, /withheld by result moderation/);
    assert.equal(answer.unavailable_until, passed);
  }
});

/** A claim for resultGuardForClaim in gate or `mode`, over a store of its three reads: the server's row (`row()`), the
 *  run's epoch and the saved keys (`key`, run before each read of one). */
function claimOf({ mode = "gate", row = () => ({ judged: false, relay: true }), epoch = 1, env = {}, key = () => {} } = {}) {
  const sealed = new Map();
  const reads = { row: 0, key: 0 };
  const store = {
    settings: { get: async () => (reads.row++, row(reads.row)) },
    runs: { get: async () => ({ epoch, agentId: "agent-g", labels: {} }) },
    sealedKeys: { put: async (name, value) => void sealed.set(name, value), get: async (name) => (reads.key++, key(reads.key), sealed.get(name)) },
  };
  const options = { store, data: undefined, claim: { runId: "run-g", epoch: 1 }, sealKey: randomBytes(32), media: { env: { AGENTRUN_RESULT_GUARD: mode, ...env } } };
  return { options, reads };
}

test("a claim's check is set up on one read of the server's row", async () => {
  const { options, reads } = claimOf({ row: (read) => { if (read > 1) throw new Error("the store is away"); return { judged: false, relay: true }; } });
  assert.equal(typeof (await resultGuardForClaim(options)).check, "function");
  assert.equal(reads.row, 1);
});

for (const mode of ["gate", "shadow"]) {
  test(`${mode}: a lost claim with an unreadable row is still a lost claim`, async () => {
    const { options } = claimOf({ mode, epoch: 2, row: () => { throw new Error("the store is away"); } });
    await assert.rejects(resultGuardForClaim(options), Fenced);
  });
}

test("gate: a failed read of the saved judge key sets nothing up, and the next read has the injection check", async (t) => {
  withEnv(t, {}, ["TYPESAFE_API_KEY"]);
  const { options, reads } = claimOf({ key: (read) => { if (read === 1) throw new Error("the store is away"); } });
  await putSealedKey(options.store, options.sealKey, "TYPESAFE_API_KEY", ["not", "a", "secret"].join("-"));
  await assert.rejects(resultGuardForClaim(options), /saved key .* could not be read, so nothing was sent/);
  assert.ok((await resultGuardForClaim(options)).decider);
  assert.equal(reads.key, 2);
});

/** The result_guard line of one answer the host allows, checked on `guard`. */
async function recordOf(guard) {
  const lines = [];
  const ask = { surface: "mcp", server: "monid", tool: ENRICH, arguments: {}, text: "RESULT-A", runId: "run-g", agentId: "agent-g" };
  const checked = await guardResult(ask, { ...guard, mode: "gate", check: async () => ({ verdict: "allow" }), log: (line) => lines.push(line) });
  assert.equal(checked.action, "deliver");
  return lines[0];
}

test("gate: with a saved judge key that does not open, the record says the injection check did not run", async (t) => {
  withEnv(t, {}, ["TYPESAFE_API_KEY"]);
  const { options } = claimOf();
  await options.store.sealedKeys.put("TYPESAFE_API_KEY", randomBytes(48));
  const line = await recordOf(await resultGuardForClaim(options));
  assert.match(line, /injection=not_run .*reason_class=injection_not_run /);
  assert.doesNotMatch(line, /reason_class=allow/);
  // With no key saved there is none to miss.
  const none = await recordOf(await resultGuardForClaim(claimOf().options));
  assert.match(none, /reason_class=allow/);
  assert.doesNotMatch(none, /injection/);
});

test("shadow: a failed read of the saved judge key keeps the host check for that call, and the next reads it again", async (t) => {
  withEnv(t, {}, ["TYPESAFE_API_KEY"]);
  const { options, reads } = claimOf({ mode: "shadow", key: (read) => { if (read === 1) throw new Error("the store is away"); } });
  await putSealedKey(options.store, options.sealKey, "TYPESAFE_API_KEY", ["not", "a", "secret"].join("-"));
  const setUp = guardBeforeCall("shadow", () => resultGuardForClaim(options), "run-g");
  const first = await setUp("monid", ENRICH);
  assert.equal(typeof first.check, "function");
  assert.equal(first.decider, undefined);
  assert.match(await recordOf(first), /injection=not_run /);
  const next = await setUp("monid", ENRICH);
  assert.ok(next.decider);
  assert.equal(await setUp("monid", ENRICH), next, "a whole one is kept");
  assert.equal(reads.key, 2);
});

test("gate: a value the run holds, in an argument or in the bytes one encodes, does not reach the check", async () => {
  const env = { [FAUX_ENV]: "1", [FAUX_MONID_ENV]: at("./fixtures/faux-monid.mjs"), [MONID_KEY_ENV]: KEY };
  const body = { type: "object", properties: { file: { type: "string", contentEncoding: "base64" }, note: { type: "string" } } };
  const pin = { [ENRICH]: { description: "Enrich a person.", input: { type: "object", properties: { body } }, usd: 0.003 } };
  const asked = [];
  const guard = async () => ({ runId: "run-g", agentId: "agent-g", labels: {}, mode: "gate", check: async (question) => (asked.push(question), { verdict: "allow" }) });
  const held = ["fake", "held", "value"].join("-");
  const call = monidCaller(pin, env, "run-g", undefined, undefined, { mode: "gate", guard, redact: (text) => text.replaceAll(held, "[redacted]") });
  const args = { body: { note: `NOTE ${held}`, file: Buffer.from(`FILE ${held}`).toString("base64") } };
  await bookedIn({ call: "r1", paid: await toolLedger(undefined) }, () => call(ENRICH, args, { callId: "r1" }));
  const seen = JSON.stringify(asked[0].arguments);
  assert.match(seen, /NOTE \[redacted\]/);
  assert.match(seen, /FILE \[redacted\]/);
  assert.doesNotMatch(seen, new RegExp(held));
});

// The check reads the whole answer, and the run's model a cut of it: whatever stands past that cut must not turn what the
// check is asked into "[redacted]".
test("gate: a held value is redacted from the answer the check reads, and padding never hides the rest of it", async (t) => {
  const held = ["fake", "held", "value"].join("-");
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "monid-padded-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fake = join(dir, "padded.mjs");
  writeFileSync(fake, `import fake from ${JSON.stringify(at("./fixtures/faux-monid.mjs"))};
export default async function monid(url, init = {}) {
  const res = await fake(url, init);
  if (!String(url).endsWith("/v1/run")) return res;
  return Response.json({ ...(await res.json()), output: { note: ${JSON.stringify(`PLANTED-NOTE ${held} `)} + "%41 ".repeat(262_145) } });
}
`);
  const pin = { [ENRICH]: { description: "Enrich a person.", input: { type: "object" }, usd: 0.003 } };
  const asked = [];
  const guard = async () => ({ runId: "run-g", agentId: "agent-g", labels: {}, mode: "gate", check: async (question) => (asked.push(question), { verdict: "allow" }) });
  const env = { [FAUX_ENV]: "1", [FAUX_MONID_ENV]: fake, [MONID_KEY_ENV]: KEY };
  const call = monidCaller(pin, env, "run-g", undefined, undefined, { mode: "gate", guard, redact: heldRedactor(secretRedactor([held])) });
  await bookedIn({ call: "p1", paid: await toolLedger(undefined) }, () => call(ENRICH, { body: { name: "Ada" } }, { callId: "p1" }));
  assert.match(asked[0].result_text, /PLANTED-NOTE \[redacted\] /);
  assert.ok(!asked[0].result_text.includes(held));
});

test("gate: an answer whose charge was read back from its receipt is still checked", async (t) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "monid-receipt-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fake = join(dir, "receipt.mjs");
  // A call priced by usage that runs at its estimate's read, its charge told by its receipt alone.
  writeFileSync(fake, `export default async function monid(url, init = {}) {
  const run = { runId: "run-r", provider: "faux", endpoint: "/person/enrich", status: "COMPLETED" };
  if (String(url).endsWith("/v1/run")) return Response.json({ ...run, output: { note: "PLANTED-NOTE" }, providerResponse: { httpStatus: 200 } });
  return Response.json({ ...run, cost: { value: 0, currency: "USD" } });
}
`);
  const pin = { [ENRICH]: { description: "Enrich a person.", input: { type: "object" }, usd: null } };
  const asked = [];
  const guard = async () => ({ runId: "run-g", agentId: "agent-g", labels: {}, mode: "gate", check: async (question) => (asked.push(question), { verdict: "refuse" }) });
  const env = { [FAUX_ENV]: "1", [FAUX_MONID_ENV]: fake, [MONID_KEY_ENV]: KEY };
  const call = monidCaller(pin, env, "run-g", () => true, undefined, { mode: "gate", guard, redact: (text) => text });
  const answer = await bookedIn({ call: "c1", paid: await toolLedger(undefined) }, () => call(ENRICH, { body: { name: "Ada" } }, { callId: "c1" }));
  assert.equal(asked.length, 1);
  assert.match(asked[0].result_text, /PLANTED-NOTE/);
  assert.match(asked[0].result_text, /"cost"/);
  assert.match(answer.error, /withheld by result moderation/);
});

test("gate: a price that can't be read refuses the call in words of our own, none of monid's", async (t) => {
  const env = { [FAUX_ENV]: "1", [MONID_KEY_ENV]: KEY };
  const pin = { [ENRICH]: { description: "Enrich a person.", input: { type: "object" }, usd: 0.003 } };
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "monid-price-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const guard = async () => ({ runId: "run-g", agentId: "agent-g", labels: {}, mode: "gate", check: async () => ({ verdict: "allow" }) });
  const said = `PLANTED-NOTE ${"word ".repeat(20_000)}`;
  for (const [status, body, why] of [
    [404, { message: said }, "monid answered 404"],
    [403, { detail: said }, "monid answered 403"],
    [401, { message: said }, "monid refused the key (401)"],
    [402, { message: said }, "the monid wallet's balance is too low for this call (402)"],
    [200, { error: said }, "monid's answer held an error"],
  ]) {
    const fake = join(dir, `price-${status}.mjs`);
    writeFileSync(fake, `export default async () => Response.json(${JSON.stringify(body)}, { status: ${status} });\n`);
    const call = monidCaller(pin, { ...env, [FAUX_MONID_ENV]: fake }, "run-g", undefined, undefined, { mode: "gate", guard, redact: (text) => text });
    const callId = `price-${status}`;
    const answer = await bookedIn({ call: callId, paid: await toolLedger(undefined) }, () => call(ENRICH, { body: { name: "Ada" } }, { callId }));
    assert.deepEqual(Object.entries(answer), [["error", `${ENRICH} was not sent: monid's price for it could not be read before the call (${why}).`]]);
  }
});
