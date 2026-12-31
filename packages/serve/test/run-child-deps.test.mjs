// A run's own process runs its loop on the plane its runner capped and chose its keys by: the start's init carries it
// (run-child-host.ts), and the process's deps hand it on as claimedPlane (run-child-deps.ts childDeps), which
// underServerCeilings takes as it is (claim-plane.test.mjs). Without it the process would read the server's settings a
// second time, and a setting changed between the two reads could leave a tool on a provider whose key it was not handed.
import assert from "node:assert/strict";
import { test } from "node:test";

const { childDeps } = await import("../dist/runner/run-child-deps.js");
const { underServerCeilings } = await import("../dist/runner/harness-loops.js");

const channel = { post: () => {}, tryPost: () => true, call: async () => undefined };
const init = { claim: { runId: "run", epoch: 1 }, data: "/nowhere", signal: new AbortController().signal };
const depsOf = (given) => childDeps(given, {}, {}, {}, channel);

test("a run's process takes the plane its start hands it as its claimed plane, and runs its launch on it; a start with none hands none", async () => {
  const plane = { web_search: "native", model: "anthropic/claude-sonnet-5-5" };
  const deps = depsOf({ ...init, plane });
  assert.deepEqual(deps.claimedPlane, plane, "the start's plane is the claim's");
  // Its launch, kept on Parallel before the runner capped it, runs on the handed plane: no settings are read for it.
  const launch = { plane: { web_search: "parallel" }, model: { provider: "anthropic", modelId: "claude-sonnet-5-5" } };
  assert.deepEqual((await underServerCeilings(deps, launch, { kind: "agentic", body: {} })).plane, plane, "the loop's plane is the one handed");
  assert.equal("claimedPlane" in depsOf(init), false, "a start with no plane hands none");
});

// Whom its server serves, in a run's own process (claude-skill-args.ts): what its runner found, never its own guess. Told
// that its server serves its owner alone (ChildInit.servesOwner), no fact says otherwise; told nothing, it is a runner
// apart that knows nothing, serving others, so claude-agent's CLI is handed no Skill args.
test("a run's process takes whom its server serves from its runner: serving its owner only when told so", async () => {
  const { servesOthers } = await import("../dist/serves-others.js");
  assert.equal(await servesOthers(depsOf({ ...init, servesOwner: true }).serverFacts()), false, "told it serves its owner alone");
  assert.equal(await servesOthers(depsOf(init).serverFacts()), true, "told nothing: serving others");
});

// Only `true` says it: a garbled value (a string, a number, an object) reads as told nothing, serving others.
test("a run's process told a garbled servesOwner counts its server as serving others", async () => {
  const { servesOthers } = await import("../dist/serves-others.js");
  for (const garbled of ["false", "true", 1, 0, "no", {}, [], null]) {
    assert.equal(await servesOthers(depsOf({ ...init, servesOwner: garbled }).serverFacts()), true, `servesOwner ${JSON.stringify(garbled)}: serving others`);
  }
});

// A harness's lines in a run's own process (its model proxy's: a stop's count, a refusal) go to its runner's log, as the
// process's own lines do: the process runs as a user of its own, and no log collects its stderr.
test("a run's process sends every harness's log line to its runner's log, one line each, without its line feed", async (t) => {
  const { harnessLog } = await import("../dist/adapters.js");
  const { harnessLogTo } = await import("../dist/harness-log-sink.js");
  t.after(() => harnessLogTo(undefined));
  const posted = [];
  childDeps(init, {}, {}, {}, { post: () => assert.fail("a log line is sent with tryPost"), tryPost: (to, method, args) => posted.push({ to, method, args }) > 0, call: async () => undefined });
  harnessLog("agy", {})("model proxy (agy-gemini): a stopped request's input, counted by its provider through the gateway", { tokens: 12_500 });
  assert.equal(posted.length, 1);
  assert.equal(posted[0].to, "runner");
  assert.equal(posted[0].method, "log");
  const line = posted[0].args[0];
  assert.ok(!line.endsWith("\n"), JSON.stringify(line));
  const parsed = JSON.parse(line);
  assert.equal(parsed.event, "harness");
  assert.equal(parsed.harness, "agy");
  assert.equal(parsed.tokens, 12_500);
});

test("a child only asks for enabled web result checks and sends no identity", async () => {
  assert.equal(depsOf(init).resultCheck, undefined);
  const calls = [];
  const deps = childDeps({ ...init, resultCheck: true }, {}, {}, {}, {
    post() {},
    async call(...args) { calls.push(args); return { verdict: "allow" }; },
  });
  const page = { tool: "web_fetch", arguments: { host: "public.example", path: "/notes" }, result_text: "PAGE-A" };
  const answer = await deps.resultCheck({ ...page, run_id: "other", agent_id: "other", labels: { batch: "other" } });
  assert.deepEqual(answer, { verdict: "allow" });
  assert.deepEqual(calls, [["runner", "resultCheck", [page]]]);
  const controller = new AbortController();
  await deps.resultCheck(page, controller.signal);
  assert.equal(calls[1][2][1], controller.signal, "the runner receives the check's cancellation signal");
});

test("the runner takes web result identity from its claim even when a child supplies other ids", async () => {
  const { checkedResultOf } = await import("../dist/runner/run-child-host.js");
  const run = { agentId: "agent-a", labels: { batch: "blue" } };
  const page = { tool: "browser_read", arguments: { host: "public.example", path: "/notes" }, result_text: "PAGE-A" };
  const other = { ...page, run_id: "other", agent_id: "other", labels: { batch: "other" }, result_chars: 1 };
  assert.deepEqual(checkedResultOf(other, run, "run-a"), {
    ...page, kind: "connector_result", agent_id: run.agentId, run_id: "run-a", labels: run.labels, result_chars: 6,
  });
  const search = checkedResultOf({ ...other, tool: "web_search", arguments: {} }, run, "run-a");
  assert.deepEqual([search.tool, search.arguments, search.run_id], ["web_search", {}, "run-a"]);
  assert.throws(() => checkedResultOf({ ...other, tool: "other" }, run, "run-a"), /web result/);
  assert.throws(() => checkedResultOf({ ...other, result_text: "a".repeat(16_001) }, run, "run-a"), /web result/);
});

test("no launch hook leaves the web result check disabled on both sides of a claim", async () => {
  const { webCheckFor } = await import("../dist/runner/web-check.js");
  let reads = 0;
  const settings = { get: async () => { reads++; return undefined; } };
  const runner = { env: {}, store: { settings } };
  assert.equal(await webCheckFor(runner), undefined);
  assert.equal(reads, 1);
  const child = depsOf(init);
  assert.equal(await webCheckFor({ ...child, env: {}, store: { settings } }), undefined);
  const resultCheck = async () => ({ verdict: "allow" });
  assert.equal(await webCheckFor({ ...runner, resultCheck, env: { AGENTRUN_PAGE_GUARD: "off" } }), resultCheck);
  assert.equal(await webCheckFor({ ...runner, env: { AGENTRUN_WEB_RESULT_GUARD: "off" } }), undefined);
  assert.equal(reads, 1, "the child and disabled mode make no relay reads");
});

test("a child abort reaches the runner's pending result check over the run channel", { timeout: 30_000 }, async t => {
  const { storeOn } = await import("./store-helpers.mjs");
  const { childLoops } = await import("../dist/runner/run-child-host.js");
  const { launchBody } = await import("../dist/run-launch.js");
  const { heldRedactor } = await import("../dist/runner/redact.js");
  const { store, dir: data } = await storeOn(t);
  await store.agents.create({ id: "agent", name: "Reader" }, { id: "rev", kind: "agentic", body: { instructions: "Read.", tools: [] } });
  await store.runs.create({ id: "run", agentId: "agent", revisionId: "rev" }, {
    body: launchBody({ input: { content: "Read." }, title: "Read", place: { mode: "runner" }, harness: "pi" }),
  });
  const claim = await store.claim("run", "fixture", { leaseMs: 60_000 });
  // The child waits for the runner to enter resultCheck before stopping just that check.
  const child = `
    import { Socket } from "node:net";
    import { Channel } from ${JSON.stringify(new URL("../dist/runner/run-channel.js", import.meta.url).href)};
    import { childDeps } from ${JSON.stringify(new URL("../dist/runner/run-child-deps.js", import.meta.url).href)};
    const channel = new Channel(new Socket({ fd: 4, readable: true, writable: true }), { onClose: () => process.exit(0) });
    channel.expose("loop", async (method, [init]) => {
      if (method !== "start") return;
      const deps = childDeps(init, {}, {}, {}, channel);
      const stop = new AbortController();
      const pending = deps.resultCheck({ tool: "web_fetch", arguments: {}, result_text: "PAGE-A" }, stop.signal);
      await channel.call("runner", "flush", []);
      stop.abort("read stopped");
      await pending;
      return { state: "interrupted" };
    });
  `;
  const started = Promise.withResolvers();
  const seen = [];
  const deps = {
    store, data, sealKey: Buffer.alloc(32), env: { AGENTRUN_PAGE_GUARD: "gate" },
    async resultCheck(question, signal) {
      seen.push([question.run_id, signal instanceof AbortSignal, signal?.aborted]);
      started.resolve();
      if (signal && !signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      seen.push(signal?.reason);
      return { verdict: "unjudged" };
    },
  };
  const argv = [process.execPath, "--input-type=module", "-e", child];
  const loop = childLoops({ deps, isolation: { kind: "process", why: "test" }, log: () => {}, argv })({
    signal: t.signal, journal: c => store.journal(c), flush: () => started.promise,
    delivered: Promise.resolve(), redact: heldRedactor(text => text),
  });
  await loop.start(claim);
  assert.deepEqual(seen, [["run", true, false], "read stopped"]);
});

test("only an explicit command grant from the runner enables a child's command tokens", () => {
  for (const commandGrants of [undefined, false, "true", 1, {}]) {
    assert.equal(depsOf({ ...init, commandGrants }).commandGrants, false);
  }
  assert.equal(depsOf({ ...init, commandGrants: true }).commandGrants, true);
});

test("strict command grants survive a filtered child environment and the runner refuses direct token requests", { timeout: 30_000 }, async t => {
  const { storeOn } = await import("./store-helpers.mjs");
  const { childLoops } = await import("../dist/runner/run-child-host.js");
  const { launchBody } = await import("../dist/run-launch.js");
  const { heldRedactor } = await import("../dist/runner/redact.js");
  const { sealRunLaunch } = await import("../dist/store/seal.js");
  const { onePasswordFixture } = await import("./fixtures/onepassword.mjs");
  const { leaseFor, dropLease } = await import("../dist/onepassword/lease.js");
  const { hookServer } = await import("./trigger-support.mjs");
  const { besideLearningJudge, writeLearningJudge } = await import("../dist/learning-judge.js");
  const { mintSecret } = await import("../dist/standard-webhooks.js");
  const { store, dir: data } = await storeOn(t);
  const hook = await hookServer(t);
  await writeLearningJudge(store.settings, { judged: false, relay: true });
  t.after(besideLearningJudge(data, { url: hook.url, secret: mintSecret() }));
  const sealKey = Buffer.alloc(32);
  const vault = onePasswordFixture(data);
  await store.agents.create({ id: "agent", name: "Reader" }, { id: "rev", kind: "agentic", body: { instructions: "Read.", tools: ["bash"] } });
  await store.runs.create({ id: "run", agentId: "agent", revisionId: "rev" }, {
    body: launchBody({ input: { content: "Read." }, title: "Read", place: { mode: "runner" }, harness: "pi", github: "operator" }),
    sealed: sealRunLaunch(sealKey, "run", { onepassword: vault.token }),
  });
  const claim = await store.claim("run", "fixture", { leaseMs: 60_000 });
  t.after(() => dropLease(claim));
  const child = `
    import { Socket } from "node:net";
    import { Channel } from ${JSON.stringify(new URL("../dist/runner/run-channel.js", import.meta.url).href)};
    import { childDeps } from ${JSON.stringify(new URL("../dist/runner/run-child-deps.js", import.meta.url).href)};
    delete process.env.AGENTRUN_COMMAND_GRANTS;
    const channel = new Channel(new Socket({ fd: 4, readable: true, writable: true }), { onClose: () => process.exit(0) });
    channel.expose("loop", async (method, [init]) => {
      if (method !== "start") return;
      const held = channel.remote("held");
      const deps = childDeps(init, {}, {}, held, channel);
      return { state: "interrupted", sent: init.commandGrants, allowed: deps.commandGrants,
        github: !!(await held.githubToken()), vault: !!(await held.runOnePassword()) };
    });
  `;
  const deps = { store, data, sealKey, env: { AGENTRUN_COMMAND_GRANTS: "strict", AGENTRUN_1PASSWORD_FAKE: vault.path } };
  const redact = heldRedactor(text => text);
  const argv = [process.execPath, "--input-type=module", "-e", child];
  const loop = childLoops({ deps, isolation: { kind: "process", why: "test" }, log: () => {}, argv })({
    signal: t.signal, journal: c => store.journal(c), flush: async () => {},
    delivered: Promise.resolve(), redact,
  });
  assert.deepEqual(await loop.start(claim), { state: "interrupted", sent: false, allowed: false, github: false, vault: false });
  assert.equal(hook.got.some(ask => ask.sent.kind === "github_token"), false);
  assert.ok(!redact(vault.token).includes(vault.token), "the runner still redacts the token");
  const ref = "op://Shared/Sentry/credential";
  const values = await leaseFor(claim, deps).grant([ref]);
  assert.deepEqual(values.get(ref), { value: vault.values.shared });
});

test("a command stays only while the runner can cover every value in the run process", async () => {
  const { heldRedactorOf } = await import("../dist/runner/redact.js");
  const cut = heldRedactorOf([], ["initial-held-value"]);
  const calls = [];
  const held = { computer: async () => ({ keepCommands: async keys => (calls.push(keys), true) }) };
  const deps = childDeps(init, {}, {}, held, channel, undefined, cut);
  const got = await deps.computerForClaim({}, {}, {});
  const login = "server-login-stand-in";
  cut.hold([login]);
  deps.knownToRunner?.([login]);
  assert.equal(await got.keepCommands(["a"]), true);
  cut.hold(["private-to-this-process"]);
  assert.equal(await got.keepCommands(["b"]), false);
  assert.deepEqual(calls, [["a"]]);
});
