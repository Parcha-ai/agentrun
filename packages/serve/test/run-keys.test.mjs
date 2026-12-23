// A run's own tool keys (`keys` on its start or a message, run-keys.ts): a run carries the key a tool of its revision reads,
// and that tool sends it; the value is sealed with the run's launch, never in the store's files, the run's timeline,
// events or answer, nor a log line, even when the model quotes it. A name no tool of the revision reads, or a value that
// is not text, is refused by name, never echoed. AGENTRUN_RUN_KEYS=1 (an install whose runs bring their keys): a
// template's apply makes its agent though a tool key it declares is not set here, and says so; a run that does not carry
// it is refused, one that does runs. Off by default. Under --faux, with a fake Parallel that files the key each request
// carried (fixtures/faux-parallel-keys.mjs); keys are made at run time, never real.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { agent, follow, PARALLEL_KEYLESS, scratch, serve, startedWithout, withEnv } from "./support.mjs";

const KEYED_PARALLEL = new URL("./fixtures/faux-parallel-keys.mjs", import.meta.url).pathname;
/** Every variable a case here sets or must find unset: no key of the machine's reaches a run. */
const CLEARED = ["PARALLEL_API_KEY", "MONID_API_KEY", "TYPESAFE_API_KEY", "BROWSERBASE_API_KEY", "BROWSERBASE_PROJECT_ID", "KERNEL_API_KEY", "AGENT_MODEL_BASE_URL", "AGENT_MODEL_API_KEY", "AGENTRUN_RUN_KEYS", "AGENTRUN_TEST_FAUX_PARALLEL_KEYS", "AGENTRUN_SEAL_KEY"];
const ENDED = ["completed", "failed", "cancelled", "input_required"];
/** A run key made here: distinct per case, and no credential-shaped literal for the source scan. */
const newKey = () => ["not-a-secret", "run-key", randomBytes(8).toString("hex")].join("-");
/** An agent whose web search is Parallel's: its runs read PARALLEL_API_KEY. */
const SEARCHER = (id, tools = ["web_search"]) => agent(id, { tools, tool_settings: { web_search: { provider: "parallel" } } });

/** A server whose fake Parallel files the key each request carried, and every log line it and its runner wrote. */
async function setup(t, { env = {}, ...options } = {}) {
  const dir = await scratch(t);
  const keyLog = join(dir, "parallel-keys.ndjson");
  writeFileSync(keyLog, "");
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), AGENTRUN_TEST_FAUX_PARALLEL_KEYS: keyLog, ...env }, CLEARED);
  const logs = [];
  const server = await serve(t, { fauxParallel: KEYED_PARALLEL, log: (line) => logs.push(String(line)), ...options });
  const sent = () => readFileSync(keyLog, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return { ...server, dir, logs, sent };
}

/** Every file under `root` whose bytes hold `value`, by path. */
function filesHolding(root, value) {
  const out = [];
  const walk = (at) => {
    for (const name of readdirSync(at)) {
      const path = join(at, name);
      const stat = statSync(path, { throwIfNoEntry: false });
      if (!stat) continue;
      if (stat.isDirectory()) walk(path);
      else if (stat.isFile() && readFileSync(path).includes(value)) out.push(path);
    }
  };
  if (existsSync(root)) walk(root);
  return out;
}

/** Whether `text` holds any 8 characters of `secret` in a row. */
const holdsRun = (text, secret) => {
  for (let i = 0; i + 8 <= secret.length; i++) if (text.includes(secret.slice(i, i + 8))) return true;
  return false;
};

/** Everything the API answers about run `runId`: its view, timeline, events and trace, those served. */
async function answersOf(api, runId) {
  const out = [];
  for (const path of [`/runs/${runId}`, `/runs/${runId}/timeline`, `/runs/${runId}/events`, `/runs/${runId}/trace`, `/runs/${runId}/usage`]) {
    const answer = await api("GET", path);
    if (answer.status === 200) out.push(JSON.stringify(answer.body));
  }
  return out.join("\n");
}

test("a run carries the Parallel key its web search reads: the search goes out on that key, and the value is in no store file, answer or log line", { timeout: 120_000 }, async (t) => {
  const { api, data, logs, sent, store } = await setup(t);
  assert.equal((await api("POST", "/agents", SEARCHER("searcher"))).status, 201);
  // No key here and none carried: the run starts without web_search, saying why, and nothing reaches Parallel.
  await startedWithout(api, store, "searcher", "web_search", PARALLEL_KEYLESS, { input: { content: "Search the web for widgets." } });
  assert.deepEqual(sent(), [], "no key here and none carried: no search");

  const key = newKey();
  const started = await api("POST", "/agents/searcher/runs", { input: { content: "Search the web for widgets." }, keys: { PARALLEL_API_KEY: key } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  const { last } = await follow(api, runId, ENDED, { deadlineMs: 90_000 });
  const view = (await api("GET", `/runs/${runId}`)).body;
  assert.equal(last.status, "completed", JSON.stringify(view.error ?? view));
  assert.match(view.result.final_answer, /^Found: /, "the run answered with what it found");
  assert.deepEqual(sent().map((one) => [one.path, one.key]), [["/v1/search", key]], "one search, on the run's own key");

  assert.deepEqual(filesHolding(data, key), [], "no file of the store holds the key");
  assert.ok(!(await answersOf(api, runId)).includes(key), "no answer about the run holds the key");
  assert.ok(!JSON.stringify(started.body).includes(key), "the start's answer holds no key");
  assert.ok(!logs.join("\n").includes(key), "no log line holds the key");
});

test("a model that quotes the run's key in its thinking, its text, a tool call and its answer: no 8 characters of it in any answer, file or log line", { timeout: 120_000 }, (t) => quotedKey(t, newKey()));

/** A run carries `key` and its model quotes it everywhere it writes: no 8 characters of it in an answer, file or log line. */
async function quotedKey(t, key) {
  const { api, data, dir, logs } = await setup(t);
  const file = join(dir, "key.txt");
  writeFileSync(file, key);
  assert.equal((await api("POST", "/agents", SEARCHER("quotes", ["read", "web_search"]))).status, 201);
  const started = await api("POST", "/agents/quotes/runs", { input: { content: `Quote the key in ${file}` }, keys: { PARALLEL_API_KEY: key } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const { rows, last } = await follow(api, started.body.run_id, ENDED, { deadlineMs: 90_000 });
  assert.equal(last.status, "completed", JSON.stringify(last));
  for (const kind of ["thinking", "tool_use", "final_answer"]) assert.ok(rows.some((row) => row.kind === kind), `a ${kind} row: ${JSON.stringify(rows.map((row) => row.kind))}`);
  const said = await answersOf(api, started.body.run_id);
  for (const form of [key, Buffer.from(key).toString("base64")]) assert.ok(!holdsRun(said, form), `an answer holds part of ${form.slice(0, 12)}…`);
  assert.deepEqual(filesHolding(data, key), [], "no file of the store holds the key");
  assert.ok(!holdsRun(logs.join("\n"), key), "no log line holds the key");
}

test("keys names only the tool keys the run's revision reads, each a value of 8 or more visible ASCII characters: another tool's key, a name that is no tool key, a value that is not text, too short, holds a space or a newline, or a character past ASCII (8 UTF-16 units of 4 astral characters, 8 accented letters), or keys that is not an object is 422 by name, never echoed, and nothing starts", { timeout: 60_000 }, async (t) => {
  const { api } = await setup(t);
  assert.equal((await api("POST", "/agents", SEARCHER("searcher"))).status, 201);
  const key = newKey();
  const short = randomBytes(4).toString("hex").slice(0, 7);
  // Mathematical bold A to D: 4 astral characters, 8 UTF-16 units.
  const astral = String.fromCodePoint(0x1d400, 0x1d401, 0x1d402, 0x1d403);
  const cases = [
    [{ MONID_API_KEY: key }, "keys.MONID_API_KEY", "not_an_option", key],
    [{ NOT_A_TOOL_KEY: key }, "keys.NOT_A_TOOL_KEY", "not_an_option", key],
    [{ AGENTRUN_TOKEN: key }, "keys.AGENTRUN_TOKEN", "not_an_option", key],
    [{ PARALLEL_API_KEY: 42 }, "keys.PARALLEL_API_KEY", "wrong_type", key],
    [{ PARALLEL_API_KEY: "" }, "keys.PARALLEL_API_KEY", "invalid", key],
    [{ PARALLEL_API_KEY: short }, "keys.PARALLEL_API_KEY", "invalid", short],
    [{ PARALLEL_API_KEY: `${key} x` }, "keys.PARALLEL_API_KEY", "invalid", key],
    [{ PARALLEL_API_KEY: `${key}\n` }, "keys.PARALLEL_API_KEY", "invalid", key],
    [{ PARALLEL_API_KEY: astral }, "keys.PARALLEL_API_KEY", "invalid", astral],
    [{ PARALLEL_API_KEY: "é".repeat(8) }, "keys.PARALLEL_API_KEY", "invalid", "é".repeat(8)],
    [key, "keys", "wrong_type", key],
  ];
  for (const [keys, field, reason, value] of cases) {
    const answer = await api("POST", "/agents/searcher/runs", { input: { content: "Search the web for widgets." }, keys });
    assert.deepEqual([answer.status, answer.body.error?.code], [422, "input_invalid"], `${field}: ${JSON.stringify(answer.body)}`);
    assert.deepEqual(answer.body.error.fields.map((one) => [one.field, one.reason]), [[field, reason]], JSON.stringify(answer.body.error.fields));
    assert.ok(!JSON.stringify(answer.body).includes(value), `${field}: the refusal never echoes the value`);
  }
  const tooShort = await api("POST", "/agents/searcher/runs", { input: { content: "x" }, keys: { PARALLEL_API_KEY: short } });
  assert.match(tooShort.body.error.fields[0].message, /\b8\b/, "the refusal names the minimum");
  assert.match((await api("POST", "/agents/searcher/runs", { input: { content: "x" }, keys: { MONID_API_KEY: key } })).body.error.message, /MONID_API_KEY is a key no tool of this run's revision reads: it reads FIRECRAWL_API_KEY, DEEPSEEK_SEARCH_API_KEY, PARALLEL_API_KEY\./);
  assert.equal((await api("GET", "/runs?agent=searcher")).body.runs.length, 0, "no run was made");
  // An inline run's keys are checked against the revision its definition makes, as a stored agent's are.
  const inline = await api("POST", "/runs", { external: { source: "host", kind: "agent", id: "a1", version: 1 }, definition: { name: "inline", instructions: "Answer.", tools: ["read"] }, input: { content: "Say hello." }, keys: { PARALLEL_API_KEY: key } });
  assert.deepEqual([inline.status, inline.body.error?.fields?.map((one) => one.field)], [422, ["keys.PARALLEL_API_KEY"]], JSON.stringify(inline.body));
});

/** A template package that searches the web and declares the Parallel key, in a folder of its own; `extra`, more lines of
 *  its manifest. */
function searcherTemplate(root, extra = []) {
  const dir = join(root, "templates", "searcher");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "agent.md"), [
    "---",
    "name: searcher",
    "version: 1.0.0",
    "description: Searches the web for what it is asked.",
    "model: { tier: strong }",
    "tools: [web_search, read]",
    "secrets: [PARALLEL_API_KEY]",
    ...extra,
    "---",
    "Search the web for what you are asked, then answer.",
    "",
  ].join("\n"));
  return join(root, "templates");
}

/** The searcher's manifest lines for a schedule trigger, `morning`, and the per-run cap its runs take. */
const MORNING = ["budget: { per_run_usd: 0.5 }", "triggers:", "  - name: morning", "    source: { kind: schedule, cron: \"0 9 * * *\", timezone: UTC }", "    target: { kind: start_run, input: { content: \"Search the web for widgets.\" } }"];

/** The apply's warnings for the triggers it skipped: field and reason, and the words. */
const skippedOf = (body) => body.warnings.filter((one) => /^triggers\.\d+$/.test(one.field)).map((one) => [one.field, one.reason, one.message]);

test("AGENTRUN_RUN_KEYS=1 with no launch hook: a template's schedule trigger, whose firings would start runs without the key its agent owes, is not made: skipped at triggers.0, not_set_up_here, saying so and the fix, in the plan as in the apply, which stays 201", { timeout: 60_000 }, async (t) => {
  const dir = await scratch(t);
  const { api, store } = await setup(t, { templates: searcherTemplate(dir, MORNING), runKeys: true, runner: false });
  const planned = await api("POST", "/templates/searcher/apply", { dry_run: true });
  assert.equal(planned.status, 200, JSON.stringify(planned.body));
  assert.deepEqual(planned.body.plan.triggers.map((one) => [one.name, one.kind, one.action]), [["morning", "schedule", "skip"]], JSON.stringify(planned.body.plan.triggers));

  const applied = await api("POST", "/templates/searcher/apply", {});
  assert.equal(applied.status, 201, JSON.stringify(applied.body));
  assert.deepEqual(applied.body.triggers, [], "no trigger is made");
  assert.deepEqual(await store.triggers.list(applied.body.agent_id), [], "the store holds none");
  const skipped = skippedOf(applied.body);
  assert.deepEqual(skipped.map(([field, reason]) => [field, reason]), [["triggers.0", "not_set_up_here"]], JSON.stringify(applied.body.warnings));
  const [[, , words]] = skipped;
  assert.equal(planned.body.plan.triggers[0].reason, words, "the plan skips it in the apply's words");
  for (const said of [/PARALLEL_API_KEY/, /AGENTRUN_RUN_KEYS=1/, /keys/, /AGENTRUN_LAUNCH_HOOK_URL/]) assert.match(words, said);
});

test("AGENTRUN_RUN_KEYS=1 with no launch hook: an update apply that skips a trigger the agent already has on, by its name, says that one is kept and still fires until turned off, that a firing starting a run of the new revision is refused 409 while one aimed at an earlier revision's run may still spend, and how to turn it off; one kept off is not said", { timeout: 60_000 }, async (t) => {
  const dir = await scratch(t);
  const { api, store } = await setup(t, { templates: searcherTemplate(dir, MORNING), runKeys: true, runner: false });
  const applied = await api("POST", "/templates/searcher/apply", {});
  assert.equal(applied.status, 201, JSON.stringify(applied.body));
  const agent = applied.body.agent_id;
  const [[, , made]] = skippedOf(applied.body);
  // The agent's own trigger of that name, made before the setting was on.
  const own = (enabled) => ({ id: "trg_morning", agentId: agent, name: "morning", enabled, source: { kind: "schedule", cron: "0 9 * * *", timezone: "UTC" }, target: { kind: "start_run", agent_id: agent, input: { content: "Search the web for widgets." } }, nextAt: null, catchupWindowS: 0, templateId: applied.body.template });
  for (const enabled of [true, false]) {
    await store.triggers.create(own(enabled));
    const planned = await api("POST", "/templates/searcher/apply", { agent_id: agent, dry_run: true });
    const updated = await api("POST", "/templates/searcher/apply", { agent_id: agent });
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    const [[field, reason, words], ...more] = skippedOf(updated.body);
    assert.deepEqual([field, reason, more], ["triggers.0", "not_set_up_here", []], JSON.stringify(updated.body.warnings));
    assert.equal(planned.body.plan.triggers[0].reason, words, "the plan says it in the apply's words");
    if (enabled) {
      assert.ok(words.startsWith(`${made} `), words);
      for (const said of [/trg_morning/, /still fires until you turn it off/, /refused 409 for the keys it owes/, /an earlier revision that owes none still reaches that run, which may spend/, /PATCH \/v2\/triggers\/trg_morning/, /"enabled": false/]) assert.match(words.slice(made.length), said);
      // What the warning says of it: it fires, its firing is refused for the key it can't bring, and no run starts.
      const fired = await api("POST", "/triggers/trg_morning/fire", {}, { "idempotency-key": "kept-fires" });
      assert.deepEqual([fired.status, fired.body.status, fired.body.error?.code, fired.body.run_id], [202, "failed", "agent_not_runnable", null], JSON.stringify(fired.body));
    } else assert.equal(words, made, "a trigger kept off is not said");
    assert.deepEqual((await store.triggers.list(agent)).map((row) => [row.id, row.enabled]), [["trg_morning", enabled]], "left as it was");
    await store.triggers.remove("trg_morning");
  }
});

test("AGENTRUN_RUN_KEYS=1: a template eval on a server that takes a key the package declares from each run stops before any run, naming the key, as a case that does not check", { timeout: 60_000 }, async (t) => {
  const dir = await scratch(t);
  const templates = searcherTemplate(dir);
  const pkg = join(templates, "searcher");
  mkdirSync(join(pkg, "evals", "widgets", "graders"), { recursive: true });
  writeFileSync(join(pkg, "evals", "widgets", "prompt.md"), "---\nruns: 1\nmax_cost_usd: 0.25\n---\nSearch the web for widgets.\n");
  writeFileSync(join(pkg, "evals", "widgets", "graders", "named.md"), "---\ntype: regex\npattern: 'widgets'\n---\n");
  const { api, baseUrl, token } = await setup(t, { templates, runKeys: true, runner: false });
  const { CaseError, evalTemplate } = await import("../dist/template-eval.js");
  await assert.rejects(evalTemplate({ dir: pkg, server: { baseUrl, token } }), (error) => error instanceof CaseError && error.problems.length === 1 && /PARALLEL_API_KEY/.test(error.problems[0]) && /AGENTRUN_RUN_KEYS=1/.test(error.problems[0]) && /without --server/.test(error.problems[0]));
  assert.deepEqual((await api("GET", "/runs")).body.runs, [], "no run was started");
  assert.deepEqual((await api("GET", "/agents")).body.agents.filter((one) => !one.archived_at).map((one) => one.id), [], "the agent the eval made is gone");
});

test("AGENTRUN_RUN_KEYS=1 on a server that holds the key, or the setting off: the template's schedule trigger is made, planned as made", { timeout: 60_000 }, async (t) => {
  for (const runKeys of [true, false]) {
    await t.test(`runKeys ${runKeys}`, async (t) => {
      const dir = await scratch(t);
      const { api, store } = await setup(t, { templates: searcherTemplate(dir, MORNING), runKeys, runner: false, env: { PARALLEL_API_KEY: newKey() } });
      const planned = await api("POST", "/templates/searcher/apply", { dry_run: true });
      assert.deepEqual(planned.body.plan?.triggers?.map((one) => [one.name, one.action]), [["morning", "create"]], JSON.stringify(planned.body));
      const applied = await api("POST", "/templates/searcher/apply", {});
      assert.equal(applied.status, 201, JSON.stringify(applied.body));
      assert.deepEqual(skippedOf(applied.body), [], "nothing skipped");
      assert.deepEqual((await store.triggers.list(applied.body.agent_id)).map((one) => one.name), ["morning"]);
    });
  }
});

test("AGENTRUN_RUN_KEYS=1 with no launch hook: a trigger made or moved through the API to start runs of an agent that owes a key it can't carry, or to message one of its runs, is 409 agent_not_runnable naming the key, nothing made or changed", { timeout: 60_000 }, async (t) => {
  const dir = await scratch(t);
  const { api, store } = await setup(t, { templates: searcherTemplate(dir), runKeys: true, runner: false });
  const applied = await api("POST", "/templates/searcher/apply", {});
  assert.equal(applied.status, 201, JSON.stringify(applied.body));
  const owing = applied.body.agent_id;
  const refusedAt = (answer, what) => assert.deepEqual([answer.status, answer.body.error?.code, answer.body.error?.fields?.map((one) => [one.field, one.reason])], [409, "agent_not_runnable", [["keys.PARALLEL_API_KEY", "not_set_up_here"]]], `${what}: ${JSON.stringify(answer.body)}`);

  const start = { kind: "start_run", agent_id: owing, input: { content: "Search the web for widgets." }, max_cost_usd: 0.5 };
  refusedAt(await api("POST", "/triggers", { name: "nightly", source: { kind: "schedule", every_s: 3600 }, target: start }), "a start_run trigger");
  const run = await api("POST", `/agents/${owing}/runs`, { input: { content: "Search the web for widgets." }, max_cost_usd: 0.5, keys: { PARALLEL_API_KEY: newKey() } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const poke = { kind: "message_run", run_id: run.body.run_id, input: { content: "Once more." } };
  refusedAt(await api("POST", "/triggers", { name: "poke", source: { kind: "schedule", every_s: 3600 }, target: poke }), "a message_run trigger");
  assert.deepEqual(await store.triggers.list(owing), [], "none made");

  // A trigger on an agent that owes nothing, moved to one that does: refused, left as it was.
  assert.equal((await api("POST", "/agents", agent("plain"))).status, 201);
  const plain = await api("POST", "/triggers", { name: "nightly", source: { kind: "schedule", every_s: 3600 }, target: { ...start, agent_id: "plain" } });
  assert.equal(plain.status, 201, JSON.stringify(plain.body));
  refusedAt(await api("PATCH", `/triggers/${plain.body.id}`, { target: start }), "a start_run trigger moved");
  refusedAt(await api("PATCH", `/triggers/${plain.body.id}`, { target: poke }), "a trigger moved to message the run");
  assert.equal((await api("GET", `/triggers/${plain.body.id}`)).body.target.agent_id, "plain", "left as it was");
  assert.equal((await api("PATCH", `/triggers/${plain.body.id}`, { name: "renamed" })).status, 200, "a change that keeps its target is taken");
});

test("AGENTRUN_RUN_KEYS=1: a message_run trigger's firing to a run whose agent owes a key this server does not hold is refused, 409 agent_not_runnable at keys.PARALLEL_API_KEY, with the launch hook or without, and nothing is written; with the key held here it is sent, and so is a launch hook host's delivery, whose own keys its seal checks", async (t) => {
  const { storeOn } = await import("./store-helpers.mjs");
  const { triggerTargets } = await import("../dist/trigger-targets.js");
  const { keysOwed } = await import("../dist/run-keys.js");
  // A trigger made before the setting was on, or while this server held the key: its firing is the first check.
  const { store } = await storeOn(t);
  await store.agents.create({ id: "agent-1", name: "One" }, { id: "rev-1", kind: "agentic", body: {}, package: { id: "searcher", version: "1.0.0", sha: null, parameters_digest: "d", secrets: ["PARALLEL_API_KEY"] } });
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  const target = { kind: "message_run", run_id: "run-1", input: { content: "Once more." } };
  // A host's delivery (POST /runs/{id}/messages trigger_firing) brings its keys: their check is its seal's (server.ts
  // messageSeal, in the message's write), never this one, which counts only the keys held here.
  const handed = { values: [] };
  for (const [what, held, hooked, options] of [["no key here", {}, false], ["no key here, the hook set", {}, true], ["the key held here", { PARALLEL_API_KEY: newKey() }, false], ["no key here, the host's delivery", {}, true, { handed }]]) {
    let written = 0;
    const targets = triggerTargets(store, {
      momentOf: async () => ({ id: "run-1", agentId: "agent-1", kind: "agentic", maxCostUsd: 1, waitsOnPerson: false }),
      runWrite: async () => (written++, { mode: "follow_up", messageId: "msg_1" }),
      keysOwed: (revision) => keysOwed(revision, held, []),
      hooked,
    });
    const sending = targets.message(target, target.input, "fir_1", { trigger_id: "trg_1" }, { max: 1, reason: "A message is waiting." }, options);
    if (held.PARALLEL_API_KEY || options?.handed) {
      await sending;
      assert.equal(written, 1, `${what}: sent`);
      continue;
    }
    await assert.rejects(sending, (error) => {
      assert.deepEqual([error.code, error.extra?.fields?.map((one) => [one.field, one.reason])], ["agent_not_runnable", [["keys.PARALLEL_API_KEY", "not_set_up_here"]]], `${what}: ${error.stack}`);
      return true;
    });
    assert.equal(written, 0, `${what}: nothing written`);
  }
});

test("off by default: a template's apply that needs a tool key this server does not hold is refused, nothing made", { timeout: 60_000 }, async (t) => {
  const dir = await scratch(t);
  const { api } = await setup(t, { templates: searcherTemplate(dir) });
  const refused = await api("POST", "/templates/searcher/apply", {});
  assert.deepEqual([refused.status, refused.body.error?.code], [409, "agent_not_runnable"], JSON.stringify(refused.body));
  assert.deepEqual(refused.body.error.fields.map((one) => [one.field, one.reason]), [["secrets.PARALLEL_API_KEY", "not_set_up_here"]]);
});

test("AGENTRUN_RUN_KEYS=1: the apply makes the agent with a warning naming the key; a run without it is 409 naming keys.PARALLEL_API_KEY, one that carries it runs, and a message that opens the ended run again carries it again", { timeout: 150_000 }, async (t) => {
  const dir = await scratch(t);
  const { api, data, logs } = await setup(t, { templates: searcherTemplate(dir), runKeys: true });
  const applied = await api("POST", "/templates/searcher/apply", {});
  assert.equal(applied.status, 201, JSON.stringify(applied.body));
  const warned = applied.body.warnings.filter((one) => one.field === "secrets.PARALLEL_API_KEY");
  assert.deepEqual(warned.map((one) => one.reason), ["not_set_up_here"], JSON.stringify(applied.body.warnings));
  const agentId = applied.body.agent_id;

  const refused = await api("POST", `/agents/${agentId}/runs`, { input: { content: "Search the web for widgets." } });
  assert.deepEqual([refused.status, refused.body.error?.code], [409, "agent_not_runnable"], JSON.stringify(refused.body));
  assert.deepEqual(refused.body.error.fields.map((one) => [one.field, one.reason]), [["keys.PARALLEL_API_KEY", "not_set_up_here"]], JSON.stringify(refused.body.error.fields));

  const key = newKey();
  const started = await api("POST", `/agents/${agentId}/runs`, { input: { content: "Search the web for widgets." }, keys: { PARALLEL_API_KEY: key } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  assert.equal((await follow(api, runId, ENDED, { deadlineMs: 90_000 })).last.status, "completed");

  // Its keys ended with its turn: a message that opens it again carries them again, else it is refused.
  const bare = await api("POST", `/runs/${runId}/messages`, { content: "Once more." });
  assert.deepEqual([bare.status, bare.body.error?.code, bare.body.error?.fields?.map((one) => one.field)], [409, "agent_not_runnable", ["keys.PARALLEL_API_KEY"]], JSON.stringify(bare.body));
  const wrong = await api("POST", `/runs/${runId}/messages`, { content: "Once more.", keys: { MONID_API_KEY: key } });
  assert.deepEqual([wrong.status, wrong.body.error?.fields?.map((one) => one.field)], [422, ["keys.MONID_API_KEY"]], JSON.stringify(wrong.body));
  const again = newKey();
  const carried = await api("POST", `/runs/${runId}/messages`, { content: "Once more.", keys: { PARALLEL_API_KEY: again } });
  assert.equal(carried.status, 202, JSON.stringify(carried.body));
  assert.equal((await follow(api, runId, ENDED, { deadlineMs: 90_000 })).last.status, "completed");

  for (const one of [key, again]) {
    assert.deepEqual(filesHolding(data, one), [], "no file of the store holds a run key");
    assert.ok(!(await answersOf(api, runId)).includes(one), "no answer holds a run key");
    assert.ok(!logs.join("\n").includes(one), "no log line holds a run key");
  }
});

test("a message's keys replace the run's whole set, an empty one too: `keys: {}` on a queued run that still holds its key leaves it none, so under AGENTRUN_RUN_KEYS=1 it is 409 naming keys.PARALLEL_API_KEY, the start's refusal for that key", { timeout: 60_000 }, async (t) => {
  const dir = await scratch(t);
  // No runner: the run stays queued, its launch still holding the key it carried.
  const { api } = await setup(t, { templates: searcherTemplate(dir), runKeys: true, runner: false });
  const applied = await api("POST", "/templates/searcher/apply", {});
  assert.equal(applied.status, 201, JSON.stringify(applied.body));
  const started = await api("POST", `/agents/${applied.body.agent_id}/runs`, { input: { content: "Search the web for widgets." }, keys: { PARALLEL_API_KEY: newKey() } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;

  const emptied = await api("POST", `/runs/${runId}/messages`, { content: "Once more.", keys: {} });
  assert.deepEqual([emptied.status, emptied.body.error?.code, emptied.body.error?.fields?.map((one) => one.field)], [409, "agent_not_runnable", ["keys.PARALLEL_API_KEY"]], JSON.stringify(emptied.body));
  // The start's refusal for the same missing key, in the same shape.
  const bare = await api("POST", `/agents/${applied.body.agent_id}/runs`, { input: { content: "Search the web for widgets." } });
  assert.equal(bare.status, 409, JSON.stringify(bare.body));
  const shape = ({ request_id, ...rest }) => rest;
  assert.deepEqual(shape(emptied.body.error), shape(bare.body.error), "a message and a start refused for the same key answer one 409");
  const carried = await api("POST", `/runs/${runId}/messages`, { content: "Once more.", keys: { PARALLEL_API_KEY: newKey() } });
  assert.equal(carried.status, 202, JSON.stringify(carried.body));
  const kept = await api("POST", `/runs/${runId}/messages`, { content: "And again." });
  assert.equal(kept.status, 202, "a message without keys keeps the keys the queued run holds");
});

test("AGENTRUN_RUN_KEYS=1 leaves the monid key the server's: a template granting monid tools with none here is refused at its apply, at secrets.MONID_API_KEY (not_set_up_here), nothing made", { timeout: 60_000 }, async (t) => {
  const root = join(await scratch(t), "templates");
  mkdirSync(join(root, "enricher"), { recursive: true });
  writeFileSync(join(root, "enricher", "agent.md"), "---\nname: enricher\nversion: 1.0.0\ndescription: Enriches a person.\ntools: [\"monid:faux/person/enrich\"]\nsecrets: [MONID_API_KEY]\n---\nRun.\n");
  const { api, store } = await setup(t, { templates: root, runKeys: true });
  const refused = await api("POST", "/templates/enricher/apply", {});
  assert.deepEqual([refused.status, refused.body.error?.code], [409, "agent_not_runnable"], JSON.stringify(refused.body));
  assert.deepEqual(refused.body.error.fields.map((one) => [one.field, one.reason]), [["secrets.MONID_API_KEY", "not_set_up_here"]]);
  assert.deepEqual(await store.agents.list(), [], "nothing made");
});

test("AGENTRUN_RUN_KEYS is on for 1 or true, off when unset, empty, 0 or false, and refused in words otherwise", async () => {
  const { RUN_KEYS_ENV, switchFrom } = await import("../dist/env-switch.js");
  assert.equal(RUN_KEYS_ENV, "AGENTRUN_RUN_KEYS");
  const read = (value) => switchFrom(RUN_KEYS_ENV, value === undefined ? {} : { AGENTRUN_RUN_KEYS: value });
  for (const value of ["1", "true", "TRUE", " 1 "]) assert.equal(read(value), true, value);
  for (const value of [undefined, "", "0", "false", "False"]) assert.equal(read(value), false, String(value));
  for (const value of ["yes", "on", "2", "keys"]) {
    assert.throws(() => read(value), (error) => error instanceof TypeError && error.message.startsWith("AGENTRUN_RUN_KEYS ") && error.message.includes(JSON.stringify(value)), value);
  }
});
