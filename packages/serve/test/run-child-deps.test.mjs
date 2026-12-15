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
