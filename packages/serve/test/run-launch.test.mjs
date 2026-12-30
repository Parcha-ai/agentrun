// A run's launch record (run-launch.ts): what the server writes at start (input, title, place, the per-run cap, the
// trigger that fired it and who the first message is from) and the runner reads at its claim to build the run's spec. The
// record carries no process, door or marker: it is one JSON body, written once. These pin the body's shape and the
// input-origin fail-safe (#1856): a forged or lost origin never reads as the person's or the owner's.
import assert from "node:assert/strict";
import { test } from "node:test";

const { launchBody, readLaunchBody, keepInputOrigin, learningStartOf } = await import("../dist/run-launch.js");

test("a pane keeps the region checked before it had an Archil disk without inventing a disk pin", () => {
  const launch = { input: { content: "" }, title: "Pane", place: { mode: "runner" }, pane: "codex" };
  const body = launchBody({ ...launch, paneDiskRegion: "aws-us-east-1" });
  assert.equal(body.archil_disk, undefined);
  assert.equal(body.pane_disk_region, "aws-us-east-1");
  assert.deepEqual(readLaunchBody(body), { ...launch, paneDiskRegion: "aws-us-east-1" });
  assert.deepEqual(readLaunchBody(launchBody(launch)), launch, "an old launch keeps the region absent");
});

test("a retired pane keeps its title, input and cap in the saved launch", () => {
  const launch = { input: { content: "Check the plan" }, title: "Review", maxCostUsd: 1, place: { mode: "runner" } };
  const body = launchBody(launch);
  for (const pane of ["pi", "claude", "agy"]) {
    assert.deepEqual(readLaunchBody({ ...body, pane }), { ...launch, pane }, pane);
  }
  for (const pane of [null, "", false]) assert.equal(readLaunchBody({ ...body, pane }), undefined);
});

test("a launch keeps that its server says what the cap counts, and one without it reads without it", () => {
  const launch = { input: { content: "Check the plan" }, title: "Review", maxCostUsd: 1, place: { mode: "runner" } };
  const body = launchBody({ ...launch, capSpent: true });
  assert.equal(body.cap_spent, true);
  assert.deepEqual(readLaunchBody(body), { ...launch, capSpent: true });
  for (const cap_spent of [undefined, false, 1, "true"]) assert.deepEqual(readLaunchBody({ ...body, cap_spent }), launch, String(cap_spent));
  assert.equal("cap_spent" in launchBody(launch), false);
});

test("mcp_grants keep the pane's exact tools and prices across a wake and reject a damaged or non-pane launch", () => {
  const launch = { input: { content: "" }, title: "Pane", place: { mode: "runner" } };
  const calc = { url: "https://calc.example/mcp", tools: [{ name: "add", inputSchema: { type: "object" } }], prices: { add: 0 } };
  const pane = { ...launch, pane: "codex", paneMcpPin: { calc } };
  const body = JSON.parse(JSON.stringify(launchBody(pane)));
  assert.deepEqual(readLaunchBody(body), pane);
  assert.deepEqual(launchBody({ ...launch, paneMcpPin: { calc } }), launch);
  assert.equal(readLaunchBody({ ...body, pane: undefined }), undefined);
  for (const tools of [[], ["add"], [{ name: "*", inputSchema: {} }], [{ name: "add" }]]) {
    assert.equal(readLaunchBody({ ...body, pane_mcp_pin: { calc: { ...calc, tools } } }), undefined);
  }
  for (const prices of [[], { add: -1 }, { add: "free" }]) {
    assert.equal(readLaunchBody({ ...body, pane_mcp_pin: { calc: { ...calc, prices } } }), undefined);
  }
});

test("a launch body round-trips its per-run fields", () => {
  const launch = {
    input: { messages: [{ role: "user", content: "hi" }] },
    title: "A run",
    place: { mode: "runner" },
    effort: "high",
    maxCostUsd: 2.5,
    followUp: true,
  };
  const read = readLaunchBody(launchBody(launch));
  assert.deepEqual(read, launch);
});

test("a computer held with no agent round-trips as one, refused in NO_AGENT's words; a kept agent field of any value reads as no agent, never an agent's hold; an agent's hold has none", async () => {
  const { NO_AGENT } = await import("../dist/computer-held.js");
  const base = { input: { content: "hold it" }, title: "Held", place: { mode: "runner" } };
  const held = { ...base, hold: { minutes: 30, refused: NO_AGENT, agent: false } };
  assert.deepEqual(launchBody(held).hold, { minutes: 30, refused: NO_AGENT, agent: false });
  assert.deepEqual(readLaunchBody(launchBody(held)), held);
  // A kept agent field that is not false (a corrupt row, another version's) fails safe: no agent starts on it.
  for (const agent of [true, "no", null, 0]) {
    assert.deepEqual(readLaunchBody({ ...launchBody(base), hold: { minutes: 5, agent } }).hold, { minutes: 5, refused: NO_AGENT, agent: false }, JSON.stringify(agent));
  }
  const agents = { ...base, hold: { minutes: 30 } };
  assert.deepEqual(readLaunchBody(launchBody(agents)), agents);
  assert.equal("agent" in launchBody(agents).hold, false);
});

test("a stored launch body that still holds a cap mode (written before the one mode) reads as if it had none", () => {
  const stored = { ...launchBody({ input: { content: "go" }, title: "Old run", place: { mode: "runner" }, maxCostUsd: 2.5 }), cap_mode: "expected" };
  const read = readLaunchBody(stored);
  assert.equal(read.maxCostUsd, 2.5);
  assert.equal("capMode" in read, false);
  assert.equal("cap_mode" in launchBody(read), false, "written back, it carries no mode");
});

test("a launch body round-trips every field a run's spec is built from", () => {
  const launch = {
    input: { content: "go" },
    title: "A full run",
    place: { mode: "sandbox", box: "docker" },
    harness: "codex",
    model: { provider: "anthropic", modelId: "claude-x" },
    effort: "high",
    maxCostUsd: 5,
    plane: { model: "a-model" },
    approvers: true,
    documents: "/docs",
    boxAllow: ["example.com", "8.8.8.0/24"],
    followUp: true,
  };
  assert.deepEqual(readLaunchBody(launchBody(launch)), launch);
});

test("box_allow round-trips the 'none' sentinel as well as a list", () => {
  const read = readLaunchBody(launchBody({ input: {}, title: "", place: { mode: "runner" }, boxAllow: "none" }));
  assert.equal(read.boxAllow, "none");
});

test("box_allow_set round-trips the operator's marker, and a launch without it reads as the default's", () => {
  const set = { input: {}, title: "", place: { mode: "runner" }, boxAllow: ["api.example.com"], boxAllowSet: true };
  assert.equal(launchBody(set).box_allow_set, true);
  assert.deepEqual(readLaunchBody(launchBody(set)), set);
  const unset = readLaunchBody(launchBody({ input: {}, title: "", place: { mode: "runner" }, boxAllow: ["pypi.org"] }));
  assert.equal(unset.boxAllowSet, undefined);
  assert.equal(readLaunchBody({ place: { mode: "runner" }, box_allow: ["pypi.org"], box_allow_set: "yes" }).boxAllowSet, undefined, "only true marks it");
});

test("a built-in learning run's launch body reads without loss", () => {
  // The runner writes this exact body for a learning run; the factory picks by its harness.
  const body = { harness: "learning", input: { runId: "run-1" }, title: "Learn from run-1", place: { mode: "runner" } };
  const read = readLaunchBody(body);
  assert.deepEqual(read, { input: { runId: "run-1" }, title: "Learn from run-1", place: { mode: "runner" }, harness: "learning" });
  // The loop factory reads the harness off the stored body itself, not only through readLaunchBody.
  assert.equal(body.harness, "learning");
});

test("a launch body with no optional fields reads them absent", () => {
  const read = readLaunchBody(launchBody({ input: { ask: "x" }, title: "", place: { mode: "runner" } }));
  assert.deepEqual(read, { input: { ask: "x" }, title: "", place: { mode: "runner" } });
  assert.equal("effort" in read, false);
  assert.equal("trigger" in read, false);
  assert.equal("inputOrigin" in read, false);
});

test("a sandbox place keeps its box", () => {
  const read = readLaunchBody(launchBody({ input: {}, title: "", place: { mode: "sandbox", box: "docker" } }));
  assert.deepEqual(read.place, { mode: "sandbox", box: "docker" });
});

test("a body that is not an object, or names no place, reads as none", () => {
  assert.equal(readLaunchBody(null), undefined);
  assert.equal(readLaunchBody("x"), undefined);
  assert.equal(readLaunchBody({ input: {}, title: "" }), undefined);
});

// #1856: the input's origin is kept only if it names the run's own trigger with owner === (the source is a schedule).
test("a schedule origin that names the run's trigger with owner true is kept", () => {
  const trigger = { id: "trig-1", firing_key: "k1" };
  const origin = { kind: "trigger", trigger_id: "trig-1", source: "schedule", owner: true };
  assert.deepEqual(keepInputOrigin(origin, trigger), origin);
});

test("a webhook origin that names the run's trigger with owner false is kept", () => {
  const trigger = { id: "trig-1", firing_key: "k1" };
  const origin = { kind: "trigger", trigger_id: "trig-1", source: "webhook", owner: false };
  assert.deepEqual(keepInputOrigin(origin, trigger), origin);
});

test("a schedule origin claiming owner false is rebuilt owner false, source kept", () => {
  const trigger = { id: "trig-1", firing_key: "k1" };
  // owner must equal (source === "schedule"); a schedule claiming owner false does not hold up, so it is rebuilt.
  const got = keepInputOrigin({ kind: "trigger", trigger_id: "trig-1", source: "schedule", owner: false }, trigger);
  assert.deepEqual(got, { kind: "trigger", trigger_id: "trig-1", source: "webhook", owner: false });
});

test("a webhook origin claiming owner true is rebuilt owner false, its source kept", () => {
  const trigger = { id: "trig-1", firing_key: "k1" };
  const got = keepInputOrigin({ kind: "trigger", trigger_id: "trig-1", source: "webhook", owner: true }, trigger);
  assert.deepEqual(got, { kind: "trigger", trigger_id: "trig-1", source: "webhook", owner: false });
});

test("an origin that names another trigger is rebuilt for the run's own, owner false", () => {
  const trigger = { id: "trig-1", firing_key: "k1" };
  const got = keepInputOrigin({ kind: "trigger", trigger_id: "other", source: "github", owner: false }, trigger);
  assert.deepEqual(got, { kind: "trigger", trigger_id: "trig-1", source: "github", owner: false });
});

test("no origin at all, with a trigger, is rebuilt owner false as a webhook", () => {
  const trigger = { id: "trig-1", firing_key: "k1" };
  assert.deepEqual(keepInputOrigin(undefined, trigger), { kind: "trigger", trigger_id: "trig-1", source: "webhook", owner: false });
});

test("with no trigger there is no input origin", () => {
  assert.equal(keepInputOrigin({ kind: "trigger", trigger_id: "trig-1", source: "schedule", owner: true }, null), undefined);
});

test("readLaunchBody applies the fail-safe through the body's own trigger", () => {
  // The body carries the trigger and a forged owner-true webhook origin; the read rebuilds it owner false.
  const body = launchBody({
    input: {},
    title: "",
    place: { mode: "runner" },
    trigger: { id: "trig-1", firing_key: "k1" },
    inputOrigin: { kind: "trigger", trigger_id: "trig-1", source: "webhook", owner: true },
  });
  const read = readLaunchBody(body);
  assert.deepEqual(read.trigger, { id: "trig-1", firing_key: "k1" });
  assert.deepEqual(read.inputOrigin, { kind: "trigger", trigger_id: "trig-1", source: "webhook", owner: false });
});

test("a launch body keeps the run's ready file ids in order, for the runner to copy at its claim", () => {
  const read = readLaunchBody(launchBody({ input: { content: "hi" }, title: "t", place: { mode: "runner" }, files: ["f-2", "f-1"] }));
  assert.deepEqual(read.files, ["f-2", "f-1"]);
});

test("a launch body with no files reads none, never an empty list", () => {
  const read = readLaunchBody(launchBody({ input: { content: "hi" }, title: "t", place: { mode: "runner" } }));
  assert.equal(read.files, undefined);
});

test("a launch body round-trips the run's learning start (seed sha, # Learned section, the learned workflows it lists); none listed is no field", () => {
  const learning = { seed: "seed-abc", section: "# Learned\n- Be brief.\n", workflows: ["classify", "answer"] };
  const read = readLaunchBody(launchBody({ input: { content: "hi" }, title: "t", place: { mode: "runner" }, learning }));
  assert.deepEqual(read.learning, learning);
  assert.deepEqual(learningStartOf(read), learning);
  const none = readLaunchBody(launchBody({ input: { content: "hi" }, title: "t", place: { mode: "runner" }, learning: { ...learning, workflows: [] } }));
  assert.equal("workflows" in none.learning, false, "no workflows: no field");
});

test("a learning start with a failed seed round-trips as seed null, section empty", () => {
  const read = readLaunchBody(launchBody({ input: { content: "hi" }, title: "t", place: { mode: "runner" }, learning: { seed: null, section: "" } }));
  assert.deepEqual(read.learning, { seed: null, section: "" });
});

test("a launch body with no learning reads none", () => {
  const read = readLaunchBody(launchBody({ input: { content: "hi" }, title: "t", place: { mode: "runner" } }));
  assert.equal(read.learning, undefined);
  assert.equal(learningStartOf(read), undefined);
});

test("a held network survives a restart and old launches never infer a mode from the package list", async () => {
  const { savedNetwork } = await import("../dist/computer-network.js");
  const hosts = ["pypi.org", "*.example.org"];
  const base = { input: { content: "go" }, title: "Held", place: { mode: "runner" }, boxAllow: hosts };
  const read = (launch) => {
    const stored = readLaunchBody(launchBody(launch));
    return savedNetwork(stored.heldNetwork, stored.boxAllow);
  };
  assert.deepEqual(read(base), { mode: "unknown" });
  assert.deepEqual(read({ ...base, heldNetwork: "vendor" }), { mode: "open", managed_by: "vendor" });
  assert.deepEqual(read({ ...base, heldNetwork: "none" }), { mode: "none", managed_by: "server" });
  assert.deepEqual(read({ ...base, heldNetwork: "allow" }), { mode: "allow", managed_by: "server", hosts: ["*.example.org", "pypi.org"] });
  assert.deepEqual(read({ ...base, heldNetwork: "allow", boxAllow: undefined }), { mode: "unknown" });
});
