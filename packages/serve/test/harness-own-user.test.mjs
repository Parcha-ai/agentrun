// Grok Build and OpenCode need a user of their own for each run. In AgentRun's image a runner can be set to run every run
// as its own user: there neither is run, in the same words at each place that asks (harness-own-user.ts): capabilities,
// a start, a message, a runner's claim, and the run's own process, which holds the user it really has against its runner's.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { storeOn } from "./store-helpers.mjs";
import { agent, follow, serve, whenFree, withEnv } from "./support.mjs";

const [presence, own, { startRun, message }, { staysInRunner }, { refuseSharedUser, resolveRunnerLoop }, { notAllowedEndMessage }] = await Promise.all([
  import("../dist/runner/presence.js"), import("../dist/harness-own-user.js"), import("../dist/runs-over-store.js"),
  import("../dist/runner/run-child-host.js"), import("../dist/runner/harness-loops.js"), import("../dist/harness-allow.js"),
]);
const { harnessSharesUser, offersRunnersRun, refuseHarnessSharingUser } = presence;
const IMAGE = { AGENTRUN_IN_IMAGE: "1" };
const WORDS = { grok: "This server runs all runs under one user. Grok needs a user of its own for each run.", opencode: "This server runs all runs under one user. OpenCode needs a user of its own for each run." };
const UNSAID = /^This server can't tell yet whether each run has a user of its own\. (Grok|OpenCode) needs one for each run\.$/;

/** Live runners that said each of `said` (undefined: said nothing), and the marks they left. */
function hosts(...said) {
  const reads = { count: 0 };
  const rows = said.map((_, i) => ({ runner: `runner-${i}`, incarnation: `i-${i}`, refused: null, slots: 4, version: "0.1.0-beta.9999" }));
  return {
    reads,
    runners: { live: async () => (reads.count++, rows), list: async () => rows },
    settings: { all: async ({ prefix }) => said.flatMap((value, i) => (value === undefined ? [] : [{ key: `${prefix}i-${i}`, value }])) },
  };
}

test("one function decides: refused under one user and where it is not known, in the image alone, and only the two that need a user of their own", () => {
  for (const id of ["grok", "opencode"]) {
    assert.equal(own.ownUserRefusal(id, "process", true), WORDS[id]);
    assert.match(own.ownUserRefusal(id, "unsaid", true), UNSAID);
    assert.equal(own.ownUserRefusal(id, "uid", true), undefined);
    for (const kept of ["process", "unsaid", "uid"]) assert.equal(own.ownUserRefusal(id, kept, false), undefined, "a person's own machine");
  }
  assert.equal(own.ownUserRefusal(" GROK ", "process", true), WORDS.grok, "the id is read as the allow list reads it");
  for (const id of ["pi", "claude-agent", "codex", "muse", "agy"]) assert.equal(own.ownUserRefusal(id, "process", true), undefined, id);
});

test("the user a process really has: its runner's is shared, another is its own, and one that can't be read is not known", () => {
  assert.equal(own.userKept(1000, 1000), "process");
  assert.equal(own.userKept(1001, 1000), "uid");
  assert.equal(own.userKept(undefined, 1000), "unsaid");
  assert.equal(own.userKept(1001, -1), "unsaid");
});

test("the list and a start answer alike for every way runners keep their runs", async () => {
  const offers = [{ id: "grok", available: true }, { id: "opencode", available: true }, { id: "pi", available: true }];
  for (const [said, kind] of [[["uid"], "runs"], [["process"], "shared"], [["uid", "process"], "shared"], [[undefined], "unsaid"], [["uid", undefined], "unsaid"], [[], "runs"]]) {
    const { runners, settings } = hosts(...said);
    const served = await offersRunnersRun(runners, offers, undefined, settings, IMAGE);
    assert.deepEqual(served[2], offers[2], "pi is offered everywhere");
    for (const offer of served.slice(0, 2)) {
      const refused = await refuseHarnessSharingUser(runners, settings, offer.id, IMAGE).then(() => undefined, (error) => error);
      assert.equal(offer.available, kind === "runs", `${offer.id} with ${JSON.stringify(said)}`);
      assert.equal(offer.reason, refused?.message, "the same words");
      if (kind === "shared") assert.deepEqual([refused.code, refused.status, refused.message], ["harness_not_allowed", 409, WORDS[offer.id]]);
      if (kind === "unsaid") assert.deepEqual([refused.code, refused.status, UNSAID.test(refused.message)], ["unavailable", 503, true]);
    }
  }
});

test("on a host that is not the image, and for a harness that needs no user of its own, nothing is refused and no row is read", async () => {
  const { runners, settings, reads } = hosts("process");
  assert.equal(await harnessSharesUser(runners, settings, "grok", {}), undefined);
  assert.equal(await harnessSharesUser(runners, settings, "pi", IMAGE), undefined);
  assert.equal(reads.count, 0);
});

test("the list hides both when how runs are kept can't be read; one already unavailable keeps its own reason", async () => {
  const { runners } = hosts("uid");
  const broken = { all: async () => { throw new Error("down"); } };
  const [grok, opencode, pi] = await offersRunnersRun(runners, [{ id: "grok", available: true }, { id: "opencode", available: false, reason: "install it" }, { id: "pi", available: true }], undefined, broken, IMAGE);
  assert.equal(grok.available, false);
  assert.match(grok.reason, UNSAID);
  assert.equal(opencode.reason, "install it");
  assert.equal(pi.available, true);
});

const launch = { kind: "agentic", model: "x", limits: {}, input: { content: "hi" } };
const uid = { kind: "uid", helper: "/nonexistent/agentrun-runas", first: 0, slots: 1 };
const shared = { kind: "process", why: "AGENTRUN_RUN_USER=same" };
/** A runner's deps for a claim of a run on an agent of `kind`: the reads a claim makes before it opens a key. */
const claimDeps = (env, kind = "agentic") => ({
  env: { ...env, AGENTRUN_SERVE_HARNESSES: "grok,opencode,pi" }, data: "/nonexistent", serverFacts: () => ({}),
  store: { runs: { get: async () => ({ id: "run-1", revisionId: "r1" }) }, agents: { revision: async () => ({ id: "r1", kind, body: {} }) }, settings: { get: async () => undefined, all: async () => [] } },
});
const refusedAs = (id) => (error) => {
  assert.equal(error.name, "ClaimRefused", error.stack);
  assert.equal(notAllowedEndMessage(error.message), WORDS[id]);
  return true;
};

test("a runner refuses the claim of a run that would share its user, a woken or older run's as any other's, before a key is read", async () => {
  for (const id of ["grok", "opencode"]) {
    await assert.rejects(staysInRunner(claimDeps(IMAGE), id, launch, "run-1", shared), refusedAs(id));
    await assert.rejects(resolveRunnerLoop(claimDeps(IMAGE))(id, launch, "run-1"), refusedAs(id), "a claim that runs in its runner's process");
    // Each run a user of its own: the claim goes on. So does it on a person's own machine.
    await refuseSharedUser(claimDeps(IMAGE), id, launch, "run-1", "uid");
    await refuseSharedUser(claimDeps({}), id, launch, "run-1", "process");
    // A native run stays in its runner's process, as its runner's user, whatever user the others get.
    await assert.rejects(staysInRunner(claimDeps(IMAGE), id, { ...launch, native: {} }, "run-1", uid), refusedAs(id));
  }
  // What starts no program of its harness here is not refused.
  for (const starts of [{ pane: "x" }, { mediaProgram: {} }, { native: { remote: {} } }, { sdk: {} }, { cli_learning: {} }]) await refuseSharedUser(claimDeps(IMAGE), "grok", { ...launch, ...starts }, "run-1", "process");
  await refuseSharedUser(claimDeps(IMAGE, "workflow"), "opencode", launch, "run-1", "process");
});

test("a run's own process refuses when the user it really has is its runner's, though its runner meant another", async () => {
  const mine = process.getuid();
  for (const id of ["grok", "opencode"]) {
    await assert.rejects(resolveRunnerLoop(claimDeps(IMAGE), { keysCounted: true, notUser: mine })(id, launch, "run-1"), refusedAs(id));
    await assert.rejects(resolveRunnerLoop(claimDeps(IMAGE), { keysCounted: true, notUser: -1 })(id, launch, "run-1"), (error) => UNSAID.test(notAllowedEndMessage(error.message)));
    // With another user than its runner's it goes past the check: whatever it answers then is not this refusal.
    const past = await resolveRunnerLoop(claimDeps(IMAGE), { keysCounted: true, notUser: mine + 1 })(id, launch, "run-1").then(() => "", (error) => error.message);
    assert.doesNotMatch(past, /user of its own|one user/);
  }
});

test("a start and a message are refused in the image under one user with nothing made or written, and a run there stays readable", async (t) => {
  const before = process.env.AGENTRUN_IN_IMAGE;
  process.env.AGENTRUN_IN_IMAGE = "1";
  t.after(() => (before === undefined ? delete process.env.AGENTRUN_IN_IMAGE : (process.env.AGENTRUN_IN_IMAGE = before)));
  const { store } = await storeOn(t, { clock: { now: Date.now() } });
  const body = { instructions: "Answer.", harness: "grok", model: "agent-model/grok-4.7", tools: [], skills: {} };
  await store.agents.create({ id: "a1", name: "Agent one" }, { id: "r1", kind: "agentic", body });
  const revision = { id: "r1", agentId: "a1", kind: "agentic", body, createdAt: 0 };
  const entry = { agent: { id: "a1", name: "Agent one", description: null, currentRevision: "r1", createdAt: 0, archivedAt: null }, revision, version: 1, revisions: 1, sizes: new Map() };
  const deps = (host) => ({
    runBodyIssues: () => [], pinnedOf: async () => ({ revision, version: 1 }), inputIssuesOf: async () => [], explainRun: async (issues) => issues, told: (error) => error,
    runnable: async () => {}, shareShort: async () => undefined, readyFiles: async () => [], fallbackPlace: () => ({ mode: "runner" }), workflowTitle: (name) => name,
    serverSecrets: () => [], toolSettings: () => ({}), planeEnv: () => ({}), modelOf: () => ({ provider: "agent-model", modelId: "grok-4.7" }),
    refuseSharedUser: (harness) => refuseHarnessSharingUser(host.runners, host.settings, harness),
  });
  const input = { input: { content: "hi" }, max_cost_usd: 1 };
  await assert.rejects(startRun(store, deps(hosts("process")), entry, input), (error) => error.code === "harness_not_allowed" && error.message === WORDS.grok);
  assert.equal((await store.runs.list({ agentId: "a1" })).length, 0, "nothing is made");
  // Begun while each run had its own user; the runners share one since.
  const run = await startRun(store, deps(hosts("uid")), entry, input);
  const id = run.id ?? run.run?.id ?? run.runId;
  const events = async () => (await store.pendingCommands?.(id)) ?? [];
  const had = await events();
  const host = hosts("process");
  const now = Object.create(store, { runners: { value: { ...host.runners } }, settings: { value: host.settings } });
  await assert.rejects(message(now, { id, harness: "grok" }, "and then?", {}), (error) => error.code === "harness_not_allowed" && error.message === WORDS.grok);
  assert.deepEqual(await events(), had, "nothing is written");
  assert.equal((await store.runs.get(id)).id, id, "the run stays readable");
});

// Removed once the servers on them have closed; an install's folder is read-only, so it is opened first.
const folders = [];
after(() => folders.forEach((dir) => (execFileSync("chmod", ["-R", "u+rwx", dir]), rmSync(dir, { recursive: true, force: true }))));
const REAL = process.env.AGENTRUN_TEST_GROK_BINARY;
for (const image of [true, false]) {
  test(image ? "the real Grok in the image: a switcher that leaves the run's process its runner's own user has the run refused in that process, before a model request"
    : "the same switcher on a host that is not the image: the run goes on and asks its model", { timeout: 90_000, skip: !REAL && "AGENTRUN_TEST_GROK_BINARY is not set: it names the Grok Build binary to run" }, async (t) => {
    let asked = 0;
    const model = createServer((request, response) => {
      if (request.url === "/v1/models") return response.end(JSON.stringify({ data: [{ id: "grok-4.7" }] }));
      asked++;
      response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "no" } }));
    }).listen(0, "127.0.0.1");
    await new Promise((resolve) => model.once("listening", resolve));
    t.after(() => model.close());
    withEnv(t, { ...(image ? { AGENTRUN_IN_IMAGE: "1" } : {}), AGENTRUN_SERVE_HARNESSES: "grok,pi", AGENT_MODEL_BASE_URL: `http://127.0.0.1:${model.address().port}`, AGENT_MODEL_API_KEY: "not-a-secret" }, image ? [] : ["AGENTRUN_IN_IMAGE"]);
    const dir = mkdtempSync(join(tmpdir(), "own-user-"));
    folders.push(dir);
    // Runs what it is given as whoever asked: the user is never switched.
    const helper = join(dir, "agentrun-runas");
    writeFileSync(helper, `#!/bin/sh\necho "$1" >> "$0.log"\n[ "$1" = run ] || exit 0\nshift 2; while [ "$1" != -- ]; do shift; done; shift; exec "$@"\n`);
    chmodSync(helper, 0o755);
    const lines = [];
    const data = join(dir, "agents");
    const { GROK } = await import("../dist/harness-grok.js");
    assert.equal((await GROK.install(data, { fetch: async () => new Response(readFileSync(REAL)) })).installed, "now");
    const server = await serve(t, { data, faux: undefined, harnesses: false, childRuns: { isolation: { kind: "uid", helper, first: 0, slots: 1 }, log: (line) => void lines.push(line) } });
    const made = await whenFree(() => server.api("POST", "/agents", agent("own-user", { harness: "grok", model: "agent-model/grok-4.7" })));
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const begun = await server.api("POST", "/agents/own-user/runs", { input: { content: "Hello." }, max_cost_usd: 1 });
    assert.ok(begun.status < 300, JSON.stringify(begun.body));
    const { last } = await follow(server.api, begun.body.run_id, ["completed", "failed"], { deadlineMs: 60_000 });
    const { body } = await server.api("GET", `/runs/${begun.body.run_id}`);
    assert.match(readFileSync(`${helper}.log`, "utf8"), /^run$/m, "the run's process was started");
    assert.equal(last.status, "failed", lines.join("\n"));
    if (image) assert.deepEqual([body.error.message, asked], [WORDS.grok, 0], JSON.stringify(body.error));
    else {
      assert.doesNotMatch(body.error.message, /one user/);
      assert.ok(asked > 0, `it asked its model: ${JSON.stringify(body.error)}`);
    }
  });
}
