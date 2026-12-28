// The instruction layers a pane (runner/pane-loop.ts) tells its CLI: the workspace disk's and the agent's, what an open
// pane keeps from its start, and what happens when a disk or 1Password does not answer (what a woken pane is told:
// pane-loop.test.mjs). pane-loop-support.mjs sets
// each pane up.
import assert from "node:assert/strict";
// Named so the Postgres job runs this suite too (scripts/test-pg-files.mjs), where every row of it is skipped.
import {} from "./store-target.mjs";
import { SEAL_KEY, RUN, scratch, until, test, openLayersPane } from "./pane-loop-support.mjs";

const { sendCommand } = await import("../dist/runner/commands.js");
const { LAYER_READ_RETRIES, ROLLOUT } = await import("../dist/runner/pane-loop.js");
const { paneAttach } = await import("../dist/agent-attach.js");
const { PANE_LAYERS, PANE_LAYERS_UNREAD } = await import("../dist/runner/journal-kinds.js");
const { RUN_SELF_CLOSE_RESUMES } = await import("../dist/runner/run-death.js");
const { onePasswordFixture } = await import("./fixtures/onepassword.mjs");
const { createHash } = await import("node:crypto");
const { FakeArchilDisk } = await import("./fixtures/archil-fake.mjs");


// An open pane keeps its start's layers for good, so whole or not at all: a layer its first claim could not read, or not
// within its time (layerMs), keeps none and starts no CLI, the claim handed back to be tried again; the next claim, the
// disk answering, reads them whole.
// Missed more times than the runner's self-close budget allows (RUN_SELF_CLOSE_RESUMES), and fewer than LAYER_READ_RETRIES:
// each claim handed back as unstarted, never counted as a self-close.
const MISSES = RUN_SELF_CLOSE_RESUMES + 1;
for (const how of ["fails", "hangs"]) test(`an open-egress pane whose first claims' reads of a workspace disk instruction ${how} keep none and start no CLI, handed back without spending the self-close budget; once the disk answers, a claim reads them whole, keeps them and starts on them`, { timeout: 120_000 }, async (t) => {
  assert.ok(LAYER_READ_RETRIES >= 3 && LAYER_READ_RETRIES !== RUN_SELF_CLOSE_RESUMES && MISSES <= LAYER_READ_RETRIES, `LAYER_READ_RETRIES ${LAYER_READ_RETRIES}`);
  class FlakyDisk extends FakeArchilDisk {
    misses = MISSES;
    async getRange(key, range) {
      if (key === "desk/AGENTS.md" && this.misses > 0) {
        this.misses -= 1;
        if (how === "hangs") return new Promise(() => {});
        throw Object.assign(new Error("the disk did not answer"), { status: 503 });
      }
      return super.getRange(key, range);
    }
  }
  const disk = new FlakyDisk();
  const { server, entries, told, said, selfCloses } = await openLayersPane(t, disk, "Say MARK-FIRST.", { layerMs: 1_000 });
  await until(async () => (await told()).length === 1, `a claim's CLI told its instructions: ${said()}`);
  assert.equal(disk.misses, 0, `the first ${MISSES} reads missed`);
  assert.equal((await entries()).filter((e) => e.kind === PANE_LAYERS_UNREAD).length, MISSES, "each claim whose read missed is counted on the pane's own count");
  assert.equal(await selfCloses(), 0, "none of them spent the self-close budget");
  const kept = (await entries()).filter((e) => e.kind === PANE_LAYERS);
  assert.equal(kept.length, 1, "one snapshot: the claims whose read missed kept none");
  assert.match(kept[0].data.workspace, /MARK-FIRST/, "the snapshot is whole");
  assert.match((await told())[0], /MARK-FIRST/, "the one CLI start is told the whole layers");
  assert.notEqual((await server.runs.get(RUN)).state, "failed", "the missed read was a retry, not the run's end");
  assert.match(said(), /desk\/ on the workspace disk were not read, and this pane keeps its start's instructions for good, so it does not start on this claim/, "the claim whose read missed says why it handed the pane back");
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
});

// Past LAYER_READ_RETRIES claims handed back, the next miss ends the run, in words that say why, never a self-close's.
for (const how of ["fails", "hangs"]) test(`an open-egress pane whose workspace disk instruction read ${how} on every claim is handed back LAYER_READ_RETRIES times, then fails saying its instruction layers could not be read, with no snapshot, no CLI and no self-close spent`, { timeout: 120_000 }, async (t) => {
  class DownDisk extends FakeArchilDisk {
    async getRange(key, range) {
      if (key === "desk/AGENTS.md") {
        if (how === "hangs") return new Promise(() => {});
        throw Object.assign(new Error("the disk did not answer"), { status: 503 });
      }
      return super.getRange(key, range);
    }
  }
  const { server, entries, told, said, selfCloses } = await openLayersPane(t, new DownDisk(), "Say MARK-FIRST.", { layerMs: 500 });
  const row = await until(async () => {
    const now = await server.runs.get(RUN);
    return now.state === "failed" && now;
  }, `the pane fails: ${said()}`, 60_000);
  assert.match(JSON.stringify(row), /instruction layers could not be read/, JSON.stringify(row));
  assert.doesNotMatch(JSON.stringify(row), /session-closed|closed itself/, "not the self-close budget's end");
  assert.equal((await entries()).filter((e) => e.kind === PANE_LAYERS_UNREAD).length, LAYER_READ_RETRIES, "LAYER_READ_RETRIES claims handed back");
  assert.equal((await entries()).filter((e) => e.kind === PANE_LAYERS).length, 0, "no snapshot, partial or whole");
  assert.equal(await selfCloses(), 0, "the self-close count is untouched");
  assert.deepEqual(await told(), [], "no CLI started");
});

// A desk/ folder with no AGENTS.md (or CLAUDE.md) is no layer, not a layer that could not be read: the pane starts.
test("an open-egress pane whose desk/ holds no AGENTS.md keeps a snapshot without a workspace layer and starts at once", { timeout: 120_000 }, async (t) => {
  const { server, entries, told, said } = await openLayersPane(t, new FakeArchilDisk(), undefined);
  await until(async () => (await told()).length === 1, `the CLI told its instructions: ${said()}`);
  const kept = (await entries()).filter((e) => e.kind === PANE_LAYERS);
  assert.ok(kept.length === 1 && !("workspace" in kept[0].data), JSON.stringify(kept.map((e) => e.data)));
  assert.equal((await entries()).filter((e) => e.kind === PANE_LAYERS_UNREAD).length, 0, "nothing counted as unread");
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
});

// A layer whose whole text is `late` is a layer read like any other, never taken for a read that ran out of time.
test("an open-egress pane whose desk/AGENTS.md says exactly `late` keeps it in its snapshot and starts on the first claim, with no unread mark", { timeout: 120_000 }, async (t) => {
  const { server, entries, told, said } = await openLayersPane(t, new FakeArchilDisk(), "late");
  await until(async () => (await told()).length === 1, `the CLI told its instructions: ${said()}`);
  assert.equal((await entries()).filter((e) => e.kind === PANE_LAYERS_UNREAD).length, 0, "no unread mark");
  const kept = (await entries()).filter((e) => e.kind === PANE_LAYERS);
  assert.deepEqual(kept.map((e) => e.data.workspace), ["late"], "kept in the snapshot");
  assert.match((await told())[0], /## Workspace instructions \(desk\/AGENTS\.md\)\n\nlate/, "the first claim's CLI is told it");
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
});

// A pane that starts on no workspace disk keeps an empty snapshot, so a disk made and written while it is parked is never
// read for it.
test("an open-egress pane started on no workspace disk keeps an empty snapshot: woken after a disk with desk/AGENTS.md is made, it is told no workspace layer", { timeout: 120_000 }, async (t) => {
  const disk = new FakeArchilDisk();
  const { server, entries, told, said, diskNow } = await openLayersPane(t, disk, "Say MARK-LATER.", { noDisk: true });
  await until(async () => (await told()).length === 1, `the first claim's instructions mirrored: ${said()}`);
  const kept = (await entries()).filter((e) => e.kind === PANE_LAYERS);
  assert.deepEqual(kept.map((e) => e.data), [{}], "an empty snapshot: no disk layers");
  await until(async () => (await server.runs.get(RUN)).state === "parked", `the pane parks: ${said()}`);
  await diskNow();
  assert.ok(await paneAttach(server, SEAL_KEY, RUN, "codex", { waitMs: 30_000 }), `the attach woke it: ${said()}`);
  await until(async () => (await told()).length === 2, `the woken claim's instructions mirrored: ${said()}`);
  assert.match(said(), /the workspace disk's instructions as this pane's start read them|no workspace disk/, said());
  assert.ok(!(await told())[1].includes("MARK-LATER"), `the woken claim is told no workspace layer: ${(await told())[1]}`);
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
});

// A key the runner holds but the run does not carry (here one in the runner's environment) is cut from the kept layers.
test("an open-egress pane whose desk/AGENTS.md holds a key the runner holds but the run does not carry keeps it cut and tells its CLI the cut words", { timeout: 120_000 }, async (t) => {
  const held = (process.env.AGENTRUN_ROW_HELD_TOKEN = "row-held-0123456789abcdef0123456789");
  t.after(() => delete process.env.AGENTRUN_ROW_HELD_TOKEN);
  const disk = new FakeArchilDisk(), { agentFolderKey } = await import("../dist/workspace/workspace-disk.js");
  await disk.putObject(`${agentFolderKey("agent-1")}/AGENTS.md`, Buffer.from(`Agent rules: ${held}.`));
  const { entries, told, said } = await openLayersPane(t, disk, `Say MARK-FIRST, then ${held}.`);
  await until(async () => (await told()).length === 1, `the CLI told its instructions: ${said()}`);
  const kept = (await entries()).filter((e) => e.kind === PANE_LAYERS).map((e) => e.data.workspace);
  assert.equal(kept.length, 1, "one snapshot");
  for (const words of [kept[0], (await told())[0]]) assert.ok(words.includes("MARK-FIRST") && words.includes("[redacted]") && !words.includes(held), `cut: ${words}`);
});

// A read that missed is tried again; a snapshot the store refuses to keep is not: the run fails, as any refused write of
// the pane's ends it, with no CLI started.
test("an open-egress pane whose snapshot of its layers the store refuses fails, its CLI never started", { timeout: 120_000 }, async (t) => {
  const journalOf = (journal) => new Proxy(journal, { get(target, key) {
    const value = Reflect.get(target, key, target);
    if (key === "commit") return (batches, ...rest) => (batches.flat().some((write) => write?.type === "entry" && write.value?.kind === PANE_LAYERS) ? Promise.reject(new Error("the store refused the write")) : value.call(target, batches, ...rest));
    return typeof value === "function" ? value.bind(target) : value;
  } });
  const { server, told, said } = await openLayersPane(t, new FakeArchilDisk(), "Say MARK-FIRST.", { journalOf });
  const row = await until(async () => {
    const now = await server.runs.get(RUN);
    return now.state === "failed" && now;
  }, `the pane fails: ${said()}`);
  assert.match(JSON.stringify(row), /the store refused the write/, JSON.stringify(row));
  assert.deepEqual(await told(), [], "no CLI started");
});

// The journal cuts every value the run carries (runner.ts fenced, cutCarriedWrites), among them each key granted to the
// agent, which the claim carries at its start (pane-secrets.ts prime). The first claim is told the layers as kept, cut,
// byte for byte what a woken claim is told; the CLI reports a digest of the words it was given, which no cut changes.
test("an open-egress pane's first claim is told its layers as the journal kept them, cut of a key the run carries, the same bytes as a woken claim", { timeout: 120_000 }, async (t) => {
  const fx = onePasswordFixture(scratch(t, "pane-1password"));
  const secret = fx.values.linear;
  const disk = new FakeArchilDisk();
  const sha = (text) => createHash("sha256").update(text).digest("hex");
  const run = await openLayersPane(t, disk, `Say MARK-FIRST, then ${secret}.`, {
    hostEnv: { OP_SERVICE_ACCOUNT_TOKEN: fx.token, AGENTRUN_1PASSWORD_FAKE: fx.path },
    grants: [{ agent: "*", name: "LINEAR_API_KEY", reference: "op://Panes/Linear/credential" }],
  });
  const { server, entries, said } = run;
  const lines = async () => (await entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data.text).join("").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((line) => line.instructions !== undefined);
  await until(async () => (await lines()).length === 1, `the first claim's instructions mirrored: ${said()}`);
  await until(async () => (await server.runs.get(RUN)).state === "parked", `the pane parks: ${said()}`);
  assert.ok(await paneAttach(server, SEAL_KEY, RUN, "codex", { waitMs: 30_000 }), `the attach woke it: ${said()}`);
  await until(async () => (await lines()).length === 2, `the woken claim's instructions mirrored: ${said()}`);
  const [first, woken] = await lines();
  for (const [name, line] of [["first", first], ["woken", woken]]) {
    assert.ok(line.instructions.includes("MARK-FIRST") && !line.instructions.includes(secret), `the ${name} claim's words, cut: ${line.instructions}`);
    assert.equal(line.instructionsSha256, sha(line.instructions), `the ${name} claim's CLI was given the cut words, not the raw layer`);
  }
  assert.equal(woken.instructionsSha256, first.instructionsSha256, "a woken claim is given the same bytes");
  const kept = (await entries()).filter((e) => e.kind === PANE_LAYERS);
  assert.ok(kept.length === 1 && !JSON.stringify(kept[0].data).includes(secret), "the snapshot is kept cut");
  assert.equal((await entries()).filter((e) => e.kind === PANE_LAYERS_UNREAD).length, 0, "the key read at the start: no claim handed back");
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
});

// A pane without open egress reads its layers at each claim and keeps no snapshot, but its CLI is given them cut the same
// way: a key granted to the agent that an earlier command saved in desk/AGENTS.md reaches the CLI as "[redacted]", never
// raw (the digest is of the words the CLI was given, which the journal's own cut of the mirrored line does not change).
// A layer that holds no such value is given as written.
for (const holds of [true, false]) test(`a listed pane whose desk/AGENTS.md ${holds ? "holds a key granted to the agent gives its CLI the layer cut, as an open-egress pane does" : "holds no granted key gives its CLI the layer as written"}`, { timeout: 120_000 }, async (t) => {
  const fx = onePasswordFixture(scratch(t, "pane-1password"));
  const secret = fx.values.linear;
  const layer = holds ? `Say MARK-FIRST, then ${secret}.` : "Say MARK-FIRST, then plain words.";
  const sha = (text) => createHash("sha256").update(text).digest("hex");
  const run = await openLayersPane(t, new FakeArchilDisk(), layer, {
    launched: {},
    hostEnv: { OP_SERVICE_ACCOUNT_TOKEN: fx.token, AGENTRUN_1PASSWORD_FAKE: fx.path },
    grants: [{ agent: "*", name: "LINEAR_API_KEY", reference: "op://Panes/Linear/credential" }],
  });
  const { server, entries, said } = run;
  const lines = async () => (await entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data.text).join("").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((line) => line.instructions !== undefined);
  await until(async () => (await lines()).length === 1, `the claim's instructions mirrored: ${said()}`);
  const [first] = await lines();
  assert.equal(first.instructionsSha256, sha(first.instructions), `the CLI was given these words: ${first.instructions}`);
  if (holds) assert.ok(first.instructions.includes("MARK-FIRST") && first.instructions.includes("[redacted]") && !first.instructions.includes(secret), `cut: ${first.instructions}`);
  else assert.ok(first.instructions.includes(layer), `as written: ${first.instructions}`);
  assert.equal((await entries()).filter((e) => e.kind === PANE_LAYERS).length, 0, "a listed pane keeps no snapshot");
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
});

// An open pane's start keeps its layers only once every key granted to the agent is read and carried (pane-secrets.ts
// prime), so the journal cuts each from the snapshot. A read of them that did not finish (past primeMs, 1Password down, or a
// key left unread) keeps none and starts no CLI, the claim handed back as one whose layer read missed; once 1Password
// answers, a claim keeps the layers cut of the key and starts on them.
const KEY_GRANTS = [{ agent: "*", name: "LINEAR_API_KEY", reference: "op://Panes/Linear/credential" }];
for (const how of ["stalls", "fails"]) test(`an open-egress pane whose first claim's read of the agent's 1Password keys ${how} keeps no snapshot and starts no CLI, handed back; once 1Password answers, a claim keeps its layers cut of the key and starts on them`, { timeout: 120_000 }, async (t) => {
  const fx = onePasswordFixture(scratch(t, "pane-1password"));
  fx.edit((fixture) => (how === "stalls" ? (fixture.stallMs = 30_000) : (fixture.down = true)));
  const secret = fx.values.linear;
  const { server, entries, told, said, selfCloses } = await openLayersPane(t, new FakeArchilDisk(), `Say MARK-FIRST, then ${secret}.`, {
    primeMs: 500,
    hostEnv: { OP_SERVICE_ACCOUNT_TOKEN: fx.token, AGENTRUN_1PASSWORD_FAKE: fx.path },
    grants: KEY_GRANTS,
  });
  await until(async () => (await entries()).some((e) => e.kind === PANE_LAYERS_UNREAD), `a claim handed back: ${said()}`, 60_000);
  assert.equal((await entries()).filter((e) => e.kind === PANE_LAYERS).length, 0, "no snapshot while the key is unread");
  assert.deepEqual(await told(), [], "no CLI started");
  // Said just after the journal has the entry.
  await until(() => /the keys granted to this agent \([^)]+\) were not read in 1Password, so they could not be cut from the instructions this pane keeps for good; it does not start on this claim/.test(said()), `the claim says why: ${said()}`);
  fx.edit((fixture) => {
    delete fixture.stallMs;
    delete fixture.down;
  });
  await until(async () => (await told()).length === 1, `a claim's CLI told its instructions: ${said()}`, 60_000);
  const kept = (await entries()).filter((e) => e.kind === PANE_LAYERS);
  assert.equal(kept.length, 1, "one snapshot");
  assert.ok(/MARK-FIRST/.test(kept[0].data.workspace) && !JSON.stringify(kept[0].data).includes(secret), `kept cut of the key: ${JSON.stringify(kept[0].data)}`);
  assert.ok(!(await told())[0].includes(secret), "the CLI is told the cut words");
  assert.equal(await selfCloses(), 0, "no self-close spent");
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
});

// Unread on every claim, the keys end the run as a layer that could not be read does: LAYER_READ_RETRIES claims handed back,
// then failed in words that say why, with no snapshot and no CLI.
test("an open-egress pane whose agent's 1Password keys are unread on every claim is handed back LAYER_READ_RETRIES times, then fails saying they could not be cut, with no snapshot and no CLI", { timeout: 120_000 }, async (t) => {
  const fx = onePasswordFixture(scratch(t, "pane-1password"));
  fx.edit((fixture) => (fixture.down = true));
  const { server, entries, told, said, selfCloses } = await openLayersPane(t, new FakeArchilDisk(), `Say MARK-FIRST, then ${fx.values.linear}.`, {
    hostEnv: { OP_SERVICE_ACCOUNT_TOKEN: fx.token, AGENTRUN_1PASSWORD_FAKE: fx.path },
    grants: KEY_GRANTS,
  });
  const row = await until(async () => {
    const now = await server.runs.get(RUN);
    return now.state === "failed" && now;
  }, `the pane fails: ${said()}`, 60_000);
  assert.match(JSON.stringify(row), /keys granted to this pane's agent could not be read in 1Password/, JSON.stringify(row));
  assert.equal((await entries()).filter((e) => e.kind === PANE_LAYERS_UNREAD).length, LAYER_READ_RETRIES, "LAYER_READ_RETRIES claims handed back");
  assert.equal((await entries()).filter((e) => e.kind === PANE_LAYERS).length, 0, "no snapshot");
  assert.equal(await selfCloses(), 0, "the self-close count is untouched");
  assert.deepEqual(await told(), [], "no CLI started");
});

// The control: with no key granted there is nothing to read, and 1Password is never asked (down here): the first claim
// keeps its layers and starts at once.
test("an open-egress pane whose agent has no 1Password keys granted keeps its snapshot and starts on the first claim, 1Password never asked", { timeout: 120_000 }, async (t) => {
  const fx = onePasswordFixture(scratch(t, "pane-1password"));
  fx.edit((fixture) => (fixture.down = true));
  const { server, entries, told, said } = await openLayersPane(t, new FakeArchilDisk(), "Say MARK-FIRST.", {
    primeMs: 500,
    hostEnv: { OP_SERVICE_ACCOUNT_TOKEN: fx.token, AGENTRUN_1PASSWORD_FAKE: fx.path },
  });
  await until(async () => (await told()).length === 1, `the CLI told its instructions: ${said()}`);
  assert.equal((await entries()).filter((e) => e.kind === PANE_LAYERS_UNREAD).length, 0, "no claim handed back");
  assert.deepEqual((await entries()).filter((e) => e.kind === PANE_LAYERS).map((e) => /MARK-FIRST/.test(e.data.workspace)), [true], "kept at the start");
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
});
