// What a claim gives its run of what its agent learned, once the launch hook's host has had its say
// (runner/learning-served.ts servedLearning): one ask holds the corrections and every workflow the tool would run; an
// item the host does not keep is withheld (its corrections an empty section, its workflow off the tool and out of the
// first choice), every item when the ask fails; a replay of a withheld workflow is refused; no hook, or nothing to give,
// asks nothing and changes nothing.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { fakeAnthropic } from "@parcha/agentrun-harness-claude/testing";
import { LEARN, ended, made, runnerKnowsLearn, started } from "./learn-support.mjs";
import { landWorkflows, promoteChecked } from "./learned-workflow-seed-support.mjs";
import { agent, answerFlow, follow, serve, withEnv } from "./support.mjs";
import { hookServer } from "./trigger-support.mjs";

const { servedLearning } = await import("../dist/runner/learning-served.js");
const { LEARNING_JUDGE_KEY } = await import("../dist/learning-judge.js");
const { mintSecret } = await import("../dist/standard-webhooks.js");
const { ClaimRefused } = await import("../dist/runner/loop-contract.js");
const { learningCommit } = await import("../dist/learn/commit.js");
const { learningOf } = await import("../dist/learn/rows.js");

const SECTION = "# Learned\n\n- Use metric units.\n";
const BRIEF = { name: "brief", description: "Writes the weekly brief", workflow: '{"v":2,"name":"brief"}' };
const INVOICE = { name: "invoice", description: "Chases an overdue invoice", workflow: '{"v":2,"name":"invoice"}' };
const SERVE = { name: "brief", digest: "d-brief", revision: "r1", input: { topic: "x" } };
const LEARNED = { section: SECTION, workflows: [BRIEF, INVOICE], choice: { serve: SERVE, champion: BRIEF, reason: "served" } };
const RUN = { agentId: "keeper", runId: "run_1", labels: { workspace: "team:t-1" } };
const ITEMS = ["corrections", "workflow:brief", "workflow:invoice"];

/** A check that answers `answer` (or throws it, an Error), and what it was asked. */
function checkWith(answer) {
  const asked = [];
  const check = async (question) => {
    asked.push(question);
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { check, asked };
}
const keep = (verdicts) => ({ keep: true, items: Object.entries(verdicts).map(([id, verdict]) => ({ id, verdict })) });

test("each item the host does not keep is withheld, and why; the rest is given as learnedFirst chose it", async () => {
  const NONE = { section: "", workflows: [], choice: { reason: "withheld" } };
  const cases = [
    { name: "no hook: nothing withheld", answer: undefined, want: { ...LEARNED, withheld: [] } },
    { name: "all kept", answer: keep({ corrections: "keep", "workflow:brief": "keep", "workflow:invoice": "keep" }), want: { ...LEARNED, withheld: [] } },
    { name: "corrections refused", answer: keep({ corrections: "refuse", "workflow:brief": "keep", "workflow:invoice": "keep" }), want: { ...LEARNED, section: "", withheld: [{ item: "corrections", why: "refused" }] } },
    {
      name: "the workflow that serves first refused: off the tool, not served, its champion gone",
      answer: keep({ corrections: "keep", "workflow:brief": "refuse", "workflow:invoice": "keep" }),
      want: { section: SECTION, workflows: [INVOICE], choice: { reason: "withheld" }, withheld: [{ item: "workflow:brief", why: "refused" }] },
    },
    {
      name: "an item the answer leaves out is unjudged; an id it never asked about changes nothing",
      answer: keep({ corrections: "keep", "workflow:brief": "keep", "workflow:other": "refuse" }),
      want: { section: SECTION, workflows: [BRIEF], choice: LEARNED.choice, withheld: [{ item: "workflow:invoice", why: "unjudged" }] },
    },
    { name: "no verdict at all (no answer in time, or none in shape)", answer: { unjudged: "no answer" }, want: { ...NONE, withheld: ITEMS.map((item) => ({ item, why: "unjudged" })) } },
    { name: "the whole ask refused", answer: { refused: true }, want: { ...NONE, withheld: ITEMS.map((item) => ({ item, why: "refused" })) } },
    { name: "the check throws", answer: new Error("store gone"), want: { ...NONE, withheld: ITEMS.map((item) => ({ item, why: "unjudged" })) } },
  ];
  for (const one of cases) {
    const { check, asked } = checkWith(one.answer);
    assert.deepEqual(await servedLearning(check, RUN, LEARNED, {}), one.want, one.name);
    assert.equal(asked.length, 1, `${one.name}: one ask`);
    assert.deepEqual(asked[0], {
      kind: "learning_served",
      agent_id: "keeper",
      run_id: "run_1",
      labels: { workspace: "team:t-1" },
      items: [{ id: "corrections", kind: "corrections", text: SECTION }, { id: "workflow:brief", kind: "workflow", ...BRIEF }, { id: "workflow:invoice", kind: "workflow", ...INVOICE }],
    }, `${one.name}: every item whole, in one ask`);
  }
});

test("a revision the money rule asks for is not asked of a withheld workflow; a run that learns nothing, or has nothing to give, asks nothing", async () => {
  const revise = { workflow: "invoice", digest: "d-invoice", revision: "r1", served_usd: 1, by_hand_usd: 0.2, runs: 20 };
  const stopped = { section: SECTION, workflows: [BRIEF, INVOICE], choice: { revise, reason: "cost_stop" } };
  const { check } = checkWith(keep({ corrections: "keep", "workflow:brief": "keep", "workflow:invoice": "refuse" }));
  assert.deepEqual(await servedLearning(check, RUN, stopped, {}), { section: SECTION, workflows: [BRIEF], choice: { reason: "withheld" }, withheld: [{ item: "workflow:invoice", why: "refused" }] });
  for (const nothing of [{ section: undefined, workflows: [], choice: { reason: "none_laid" } }, { section: "", workflows: [], choice: { reason: "none_laid" } }]) {
    const quiet = checkWith(new Error("never asked"));
    assert.deepEqual(await servedLearning(quiet.check, RUN, nothing, {}), { ...nothing, withheld: [] });
    assert.equal(quiet.asked.length, 0, "nothing to give: no ask");
  }
  const { check: refuseAll } = checkWith({ refused: true });
  const learnsNothing = await servedLearning(refuseAll, RUN, { section: undefined, workflows: [BRIEF], choice: { reason: "none_fit" } }, {});
  assert.equal(learnsNothing.section, undefined, "a run with no # Learned section keeps none");
});

test("a replay of a workflow the host withheld is refused at its claim, not run; a replay of one it kept runs", async () => {
  const replayed = { section: SECTION, workflows: [BRIEF], choice: { serve: { ...SERVE, replay: true }, reason: "replay" } };
  const replay = { workflow: "brief", digest: "d-brief" };
  const { check: refusing } = checkWith(keep({ corrections: "keep", "workflow:brief": "refuse" }));
  await assert.rejects(servedLearning(refusing, RUN, replayed, { replay }), (error) => error instanceof ClaimRefused && /did not run/.test(error.message));
  const { check: keeping } = checkWith(keep({ corrections: "refuse", "workflow:brief": "keep" }));
  const kept = await servedLearning(keeping, RUN, replayed, { replay });
  assert.deepEqual([kept.choice, kept.workflows, kept.section], [replayed.choice, [BRIEF], ""]);
});

// Over a server: an agent's corrections and two promoted workflows, a hook whose host keeps some of them. The server is a
// local one, so its agent and learning are written through its own routes, and is then told it is API-only with its hook
// (the row its start writes for that profile, learning-judge.ts LEARNING_JUDGE_KEY), the one server that asks.
const CORRECTION = "- Answer in tables from now on.\n";
const CLI_MODEL = "claude-haiku-5-5";
const flowNamed = (name) => ({ ...answerFlow(), name });

/** A server whose agent `keeper` has learned corrections and two promoted workflows (none with `learning` false), its
 *  learning_judge row API-only with a hook when `hook` is given; `split`: each run in a process of its own, as the runner
 *  subcommand runs them (run-child-host.ts), whose runner asks the host. */
async function keeper(t, { hook, learning = true, split = false } = {}) {
  withEnv(t, {}, ["AGENT_MODEL_STRONG"]);
  const server = await serve(t, { learning: "on", faux: LEARN, ...(hook ? { launchHook: { url: hook.url, secret: mintSecret() } } : {}), ...(split ? { childRuns: {} } : {}) });
  await made(server.api, agent("keeper", { learning, instructions: "Say your prompt.\nSay your tools." }));
  if (learning) {
    const etag = (await server.api("GET", "/agents/keeper/learning/corrections")).headers.get("etag");
    assert.equal((await server.api("PUT", "/agents/keeper/learning/corrections", { text: CORRECTION }, { "if-match": etag })).status, 200);
    const flows = [{ name: "brief", description: "Writes the weekly brief", workflow: flowNamed("brief") }, { name: "invoice", description: "Chases an overdue invoice", workflow: flowNamed("invoice") }];
    await landWorkflows(server, "keeper", flows);
    await promoteChecked(server, "keeper", flows);
  }
  if (hook) await server.store.settings.put(LEARNING_JUDGE_KEY, { v: 1, judged: true, relay: true });
  return server;
}
/** The run's final answer: what the faux model was given (its system prompt, then its tools). */
async function given(api) {
  const runId = await started(api, "keeper");
  const { rows } = await ended(api, runId);
  return { runId, text: rows.findLast((row) => row.kind === "final_answer")?.text ?? "" };
}
const served = (hook) => hook.got.filter(({ sent }) => sent.kind === "learning_served");

for (const [where, split] of [["", false], [" (a run in a process of its own: its runner asks)", true]]) test(`a run is given only what its hook's host kept: refused corrections never reach its prompt, an unjudged workflow is off its tool; the run completes, and its learning says what was withheld, and why${where}`, { timeout: 180_000 }, async (t) => {
  const verdicts = { corrections: "refuse", "workflow:brief": "keep" };
  const hook = await hookServer(t, (res, sent) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(sent.kind === "learning_served" ? { verdicts: sent.items.filter(({ id }) => verdicts[id]).map(({ id }) => ({ id, verdict: verdicts[id] })) } : { verdict: "keep" }));
  });
  const { api } = await keeper(t, { hook, split });
  const { runId, text } = await given(api);
  const [ask, ...more] = served(hook);
  assert.equal(more.length, 0, "one ask a claim");
  assert.deepEqual(ask.sent.items.map(({ id }) => id), ["corrections", "workflow:brief", "workflow:invoice"]);
  assert.equal(ask.sent.items[0].text, CORRECTION.trimEnd(), "the corrections as the section would hold them");
  assert.deepEqual(ask.sent.items[2], { id: "workflow:invoice", kind: "workflow", name: "invoice", description: "Chases an overdue invoice", workflow: JSON.stringify(flowNamed("invoice")) });
  assert.equal(ask.sent.run_id, runId);
  assert.doesNotMatch(text, /Answer in tables/, text.slice(0, 600));
  assert.match(text, /# Learned\n\nNothing learned yet\./, text.slice(0, 600));
  assert.match(text, /- brief \{question\* string\}: Writes the weekly brief/, "the kept workflow is on the tool");
  assert.doesNotMatch(text, /invoice/i, "the unjudged one is not");
  const learning = await api("GET", `/runs/${runId}/learning`);
  assert.equal(learning.status, 200, JSON.stringify(learning.body));
  assert.deepEqual(learning.body.withheld, [{ item: "corrections", why: "refused" }, { item: "workflow:invoice", why: "unjudged" }]);
  assert.equal(learning.body.learned_chars, 0);
});

test("a run whose host keeps everything is given it all, one ask; learning off on that server asks nothing and is given, byte for byte, what it is on a server with no hook", { timeout: 240_000 }, async (t) => {
  const hook = await hookServer(t, (res, sent) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(sent.kind === "learning_served" ? { verdicts: sent.items.map(({ id }) => ({ id, verdict: "keep" })) } : { verdict: "keep" }));
  });
  const kept = await given((await keeper(t, { hook })).api);
  assert.equal(served(hook).length, 1);
  assert.match(kept.text, /Answer in tables/);
  assert.match(kept.text, /- invoice \{question\* string\}: Chases an overdue invoice/);
  const before = served(hook).length;
  const quiet = await hookServer(t, (res) => res.writeHead(500).end());
  const off = await given((await keeper(t, { hook: quiet, learning: false })).api);
  const bare = await given((await keeper(t, { learning: false })).api);
  assert.equal(quiet.got.length, 0, "learning off: nothing asked");
  assert.equal(served(hook).length, before);
  const day = (text) => text.replace(/Today is [^(]*\(/, "Today is (");
  assert.equal(day(off.text), day(bare.text), "the same prompt and tools, byte for byte (the day aside)");
});

test("on claude-agent (a CLI's spec) the same: refused corrections are not in any request's system prompt, an unjudged workflow is not on its tool; one ask", { timeout: 240_000 }, async (t) => {
  const requests = [];
  const fake = await fakeAnthropic({
    reply: async (request) => {
      if (request.path === "/v1/messages") requests.push(request);
      return { text: "Done." };
    },
  });
  t.after(() => fake.close());
  withEnv(t, { ANTHROPIC_API_KEY: "fake-test-key", ANTHROPIC_BASE_URL: fake.url, AGENT_MODEL: `anthropic/${CLI_MODEL}` }, ["AGENT_MODEL_BASE_URL", "AGENT_MODEL_STRONG"]);
  const verdicts = { corrections: "refuse", "workflow:brief": "keep" };
  const hook = await hookServer(t, (res, sent) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(sent.kind === "learning_served" ? { verdicts: sent.items.filter(({ id }) => verdicts[id]).map(({ id }) => ({ id, verdict: verdicts[id] })) } : { verdict: "keep" }));
  });
  const server = await serve(t, { learning: "on", faux: undefined, launchHook: { url: hook.url, secret: mintSecret() } });
  await runnerKnowsLearn(server.store);
  await made(server.api, agent("keeper", { learning: true, harness: "claude-agent", model: `anthropic/${CLI_MODEL}`, instructions: "Answer the question." }));
  const etag = (await server.api("GET", "/agents/keeper/learning/corrections")).headers.get("etag");
  assert.equal((await server.api("PUT", "/agents/keeper/learning/corrections", { text: CORRECTION }, { "if-match": etag })).status, 200);
  const flows = [{ name: "brief", description: "Writes the weekly brief", workflow: flowNamed("brief") }, { name: "invoice", description: "Chases an overdue invoice", workflow: flowNamed("invoice") }];
  await landWorkflows(server, "keeper", flows);
  await promoteChecked(server, "keeper", flows);
  await server.store.settings.put(LEARNING_JUDGE_KEY, { v: 1, judged: true, relay: true });
  const runId = await started(server.api, "keeper");
  const { view } = await ended(server.api, runId, ["completed", "failed"]);
  assert.equal(view.status, "completed", JSON.stringify(view).slice(0, 600));
  assert.equal(served(hook).length, 1, "one ask");
  assert.ok(requests.length > 0, "the harness asked the model");
  const sent = requests.map(({ body }) => JSON.stringify(body)).join("\n");
  assert.doesNotMatch(sent, /Answer in tables/, "the refused correction is in no request");
  assert.match(sent, /Writes the weekly brief/, "the kept workflow is on the tool");
  assert.doesNotMatch(sent, /Chases an overdue invoice/, "the unjudged one is not");
  assert.deepEqual((await server.api("GET", `/runs/${runId}/learning`)).body.withheld, [{ item: "corrections", why: "refused" }, { item: "workflow:invoice", why: "unjudged" }]);
});

const textOf = (content) => (typeof content === "string" ? content : (content ?? []).map((block) => block.text ?? "").join("\n"));
const systemOf = ({ body }) => (typeof body.system === "string" ? body.system : textOf(body.system));
const ZONES = ["UTC", "Pacific/Kiritimati"];

/** One claude-agent run of `keeper`, claimed twice on one session: its start, then a follow-up (POST /runs/{id}/messages),
 *  which the CLI resumes. The host answers `first`, then `second`, for the corrections (`learning`: the agent learns;
 *  `corrected`: it has corrections). The server's zone moves between the claims, so each claim's environment line names
 *  its own zone, and a request that sends a prompt saved at the first claim names the first zone. Returns the system
 *  prompts of each claim's session requests (the environment line marks them), and how many asks the host had. */
async function twoClaims(t, { first, second, learning = true, corrected = true }) {
  const requests = [];
  const fake = await fakeAnthropic({
    reply: async (request) => {
      if (request.path === "/v1/messages") requests.push(request);
      return { text: "Done." };
    },
  });
  t.after(() => fake.close());
  withEnv(t, { ANTHROPIC_API_KEY: "fake-test-key", ANTHROPIC_BASE_URL: fake.url, AGENT_MODEL: `anthropic/${CLI_MODEL}` }, ["AGENT_MODEL_BASE_URL", "AGENT_MODEL_STRONG"]);
  const zone = process.env.TZ;
  t.after(() => (zone === undefined ? delete process.env.TZ : (process.env.TZ = zone)));
  process.env.TZ = ZONES[0];
  let verdict = first;
  const hook = await hookServer(t, (res, sent) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(sent.kind === "learning_served" ? { verdicts: sent.items.map(({ id }) => ({ id, verdict: id === "corrections" ? verdict : "keep" })) } : { verdict: "keep" }));
  });
  const server = await serve(t, { learning: "on", faux: undefined, launchHook: { url: hook.url, secret: mintSecret() } });
  await runnerKnowsLearn(server.store);
  await made(server.api, agent("keeper", { learning, harness: "claude-agent", model: `anthropic/${CLI_MODEL}`, instructions: "Answer the question." }));
  if (learning && corrected) {
    const etag = (await server.api("GET", "/agents/keeper/learning/corrections")).headers.get("etag");
    assert.equal((await server.api("PUT", "/agents/keeper/learning/corrections", { text: CORRECTION }, { "if-match": etag })).status, 200);
  }
  await server.store.settings.put(LEARNING_JUDGE_KEY, { v: 1, judged: true, relay: true });
  const runId = await started(server.api, "keeper");
  assert.equal((await ended(server.api, runId, ["completed", "failed"])).view.status, "completed");
  const atFirst = requests.length;
  verdict = second;
  process.env.TZ = ZONES[1];
  const sent = await server.api("POST", `/runs/${runId}/messages`, { content: "And once more, please." });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  await follow(server.api, runId, ["completed", "failed"], { deadlineMs: 90_000, done: () => requests.length > atFirst });
  assert.equal((await ended(server.api, runId, ["completed", "failed"])).view.status, "completed");
  const session = (list) => list.map(systemOf).filter((system) => system.includes("You are running on AgentRun"));
  const claims = [session(requests.slice(0, atFirst)), session(requests.slice(atFirst))];
  assert.ok(claims[0].length && claims[1].length, `each claim asked the model: ${claims.map((c) => c.length)}`);
  return { claims, asks: served(hook).length };
}
const has = (claim, re) => claim.every((system) => re.test(system));
const hasNone = (claim, re) => claim.every((system) => !re.test(system));

test("claude-agent, one session claimed twice, the host keeps the corrections and then refuses them: the resumed requests do not carry them, and send the second claim's prompt", { timeout: 240_000 }, async (t) => {
  const { claims, asks } = await twoClaims(t, { first: "keep", second: "refuse" });
  assert.equal(asks, 2, "one ask a claim");
  assert.ok(has(claims[0], /Answer in tables/), "the first claim's requests carry the kept corrections");
  assert.ok(hasNone(claims[1], /Answer in tables/), `the refused corrections are in no request of the second claim: ${claims[1][0]?.slice(-400)}`);
  assert.ok(has(claims[1], /\(Pacific\/Kiritimati\)/), "the second claim's own prompt, not the first's");
});

test("the same refused and then kept: the resumed requests carry the corrections", { timeout: 240_000 }, async (t) => {
  const { claims } = await twoClaims(t, { first: "refuse", second: "keep" });
  assert.ok(hasNone(claims[0], /Answer in tables/), "the first claim's requests do not carry the refused corrections");
  assert.ok(has(claims[1], /Answer in tables/), `the second claim's requests carry the kept corrections: ${claims[1][0]?.slice(-400)}`);
});

test("the same kept at both claims: every request carries the corrections", { timeout: 240_000 }, async (t) => {
  const { claims } = await twoClaims(t, { first: "keep", second: "keep" });
  assert.ok(has(claims[0], /Answer in tables/) && has(claims[1], /Answer in tables/));
});

for (const [what, options] of [["an agent that does not learn", { learning: false }], ["an agent that learns and has learned nothing", { corrected: false }]]) test(`claude-agent, one session claimed twice, ${what}: the resumed requests send the prompt the CLI saved at the first claim, as before`, { timeout: 240_000 }, async (t) => {
  const { claims, asks } = await twoClaims(t, { first: "keep", second: "keep", ...options });
  assert.equal(asks, 0, "nothing to ask about");
  assert.ok(has(claims[0], /\(UTC\)/));
  assert.ok(has(claims[1], /\(UTC\)/) && hasNone(claims[1], /Kiritimati/), `the resumed requests send the first claim's saved prompt: ${claims[1][0]?.slice(0, 300)}`);
});

test("a native run's refused corrections are not in its task: it answers as with no learning, and its learning says what was withheld", { timeout: 120_000 }, async (t) => {
  const fixture = await mkdtemp(join(tmpdir(), "agentrun-native-served-"));
  const bin = join(fixture, "bin"), home = join(fixture, "codex-home"), project = join(fixture, "project");
  await Promise.all([mkdir(bin), mkdir(home), mkdir(project)]);
  const cli = new URL("./fixtures/native-pipeline-cli.mjs", import.meta.url).pathname;
  await chmod(cli, 0o755);
  await symlink(cli, join(bin, "codex"));
  withEnv(t, { PATH: `${bin}:${process.env.PATH}`, CODEX_HOME: home });
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const hook = await hookServer(t, (res, sent) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(sent.kind === "learning_served" ? { verdicts: [{ id: "corrections", verdict: "refuse" }] } : { verdict: "keep" }));
  });
  const { api, store } = await serve(t, { launchHook: { url: hook.url, secret: mintSecret() } });
  const connected = await api("POST", "/native/connect", { project, runtime: "codex" });
  assert.equal(connected.status, 200, JSON.stringify(connected.body));
  const id = connected.body.agent.agent_id;
  assert.equal((await api("POST", `/agents/${id}/native/verify`, {})).body.native.state, "ready");
  assert.equal((await api("PUT", `/agents/${id}/definition`, { definition: { instructions: "", learning: true } })).status, 200);
  await store.learning.seed(id);
  const merged = await learningCommit(learningOf(store, id), { runId: "owner-correction", reason: "The owner's correction", files: [], correction: "For release status answers, use the label Launch state followed by the status." });
  assert.equal(merged.ok, true, JSON.stringify(merged));
  await store.settings.put(LEARNING_JUDGE_KEY, { v: 1, judged: true, relay: true });
  const response = await api("POST", `/agents/${id}/runs`, { input: { content: "Report the release status. It is ready." } });
  assert.equal(response.status, 202, JSON.stringify(response.body));
  const runId = response.body.run_id;
  await follow(api, runId, ["completed"]);
  assert.deepEqual(served(hook).map(({ sent }) => sent.items.map(({ id: item }) => item)), [["corrections"]], "one ask, of the corrections");
  assert.equal((await api("GET", `/runs/${runId}`)).body.result.final_answer, "ready", "the run was not given the refused correction");
  assert.deepEqual((await api("GET", `/runs/${runId}/learning`)).body.withheld, [{ item: "corrections", why: "refused" }]);
});
