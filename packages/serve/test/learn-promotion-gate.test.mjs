// The promotion gate (runner/promotion.ts promotionGate). A new revision is checked once (startCheck): one check at a
// time, only the folder's newest, on the inputs of the agent's last compile_after completed runs; reserved before its
// runs start.
import assert from "node:assert/strict";
import { storeOn } from "./store-helpers.mjs";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";

const { promotionGate } = await import("../dist/runner/promotion.js");
const { agentDigest, putGrade, promotionOf, promotionsOf, recordPromotion } = await import("../dist/learn/promote.js");
const { secretsShown } = await import("../dist/learning.js");
const { workflowDigest } = await import("../dist/runner/workflow-first.js");

const flowOf = () => JSON.stringify({ v: 2, name: "answer", schemas: { In: { type: "object", required: ["question"], properties: { question: { type: "string" } } } }, input: { schemaId: "In" }, output: { schemaId: "In", path: "question" },
  root: { node: "agent", label: "answer", instructions: "Answer.", out: "In", as: "answer", tools: [] } });

const { launchBody, readLaunchBody } = await import("../dist/run-launch.js");
const { StoreConstraint } = await import("../dist/store/store.js");

/** Who each run here was started for (run-caller.ts): one caller, so each run learns from the others. */
const CALLER = "token:default";
/** A launch's learning start as a run that learns is launched with (its seed commit "s"). */
const LEARNING = { given: [], seed: "s", section: "" };

/** The agent's learning records in memory, as Store.learning keeps them (records, changeRecords in one write each), its
 *  saves (none), and its workflow versions: each digest a promotion record names is a version of its workflow the agent still holds. */
function learningRowsOf() {
  const kinds = new Map();
  let seq = 0;
  const stamp = (one) => ({ ...one, seq: one.seq ?? ++seq, at: one.at ?? Date.now() });
  return {
    records: async (_agentId, kind) => structuredClone(kinds.get(kind) ?? []),
    changeRecords: async (_agentId, kind, update) => {
      const out = update(structuredClone(kinds.get(kind) ?? []));
      if ("records" in out) kinds.set(kind, out.records.map(stamp));
      return out.result;
    },
    versions: async (_agentId, _kind, name) => (kinds.get("promotion") ?? []).filter((one) => one.data?.workflow === name).map((one) => ({ digest: one.data.digest })),
    // No save on its learning: no correction merged since any promotion (runner/promotion.ts holdCorrected).
    saves: async () => ({ saves: [], more: false }),
  };
}

/** Settings in memory, with the compare-and-set writes learning-work.ts makes. */
function memorySettings() {
  const kv = new Map();
  return {
    get: async (key) => (kv.has(key) ? structuredClone(kv.get(key)) : undefined),
    putIfAbsent: async (key, value) => (kv.has(key) ? kv.get(key) : (kv.set(key, structuredClone(value)), value)),
    replaceIf: async (key, was, value) => (JSON.stringify(kv.get(key)) === JSON.stringify(was) ? (kv.set(key, structuredClone(value)), true) : false),
  };
}

/** A store of `graded` graded agent runs the workflow fits (each with its launch), runs created and commands sent kept, and
 *  `replaying`: a promotion record already replaying with its runs (rows given). For the challenger and deadline checks.
 *  `path`: the path each graded run took (`agent`, or `workflow`: one a learned workflow answered alone). Its runs list
 *  newest first (a check's inputs, runner/promotion.ts checkInputs), and its revision's definition says `learning`. */
async function replayStoreOf({ graded = 6, rows: given = [], records = [], newest, champion, raced = [], creating, path = "agent", learning: setting = { serve_after: graded || 6 }, sourceBinding, denied = [] } = {}) {
  const learning = learningRowsOf();
  const rows = new Map(given.map((row) => [row.id, row]));
  const launches = new Map(given.filter((row) => row.launch).map((row) => [row.id, row.launch]));
  for (let i = 0; i < graded; i++) {
    const id = `graded-${i}`;
    rows.set(id, { id, state: "ended", metrics: { path }, archivedAt: null });
    // `denied`: the graded runs (by index) whose start denied a tool (RunCreate tool_settings).
    launches.set(id, { input: { question: `Question ${i}` }, title: `Question ${i}`, place: { mode: "runner" }, caller: CALLER, learning: LEARNING, ...(denied.includes(i) ? { toolSettings: { browser: { permission: "deny" } } } : {}) });
    await putGrade(learning, "a", { run: id, correct: true, expected: { question: `Question ${i}` }, source: "eval", at: `t${i}`, path });
  }
  for (const record of records) await recordPromotion(learning, "a", record, () => true);
  const created = [];
  const commands = [];
  const store = {
    learning,
    // No reset watermark (learn/promote.ts resetAtOf): every run is the agent's learning's. The settings a replay's start
    // writes: the claimed run's learning work names it first (learning-work.ts).
    settings: memorySettings(),
    runs: {
      // Each row is agent a's unless it names its own agent, as a given row may.
      get: async (id) => (rows.has(id) ? { agentId: "a", revisionId: "rev", ...rows.get(id) } : undefined),
      // Newest first, the agent's own, filtered and limited as the store's list is.
      list: async ({ agentId, state, archived, limit } = {}) => [...rows.values()].reverse().map((row) => ({ agentId: "a", revisionId: "rev", outcome: null, importedFrom: null, ...row }))
        .filter((row) => (agentId === undefined || row.agentId === agentId) && (state === undefined || row.state === state) && (archived === undefined || ((row.archivedAt ?? null) !== null) === archived)).slice(0, limit),
      launch: async (id) => (launches.has(id) ? { runId: id, body: launchBody(launches.get(id)), sealed: null } : Promise.reject(new Error(`no run ${id}`))),
      // A run id is the row's key: a second create under it is refused, as the store's primary key does. `raced`: ids
      // another claim creates at the same moment, its row written first.
      create: async (row, launch) => {
        await creating?.();
        if (raced.includes(row.id) && !rows.has(row.id)) rows.set(row.id, { id: row.id, state: "queued", metrics: null, archivedAt: null });
        if (rows.has(row.id)) throw new StoreConstraint(`run ${row.id} exists`, { rule: "unique", unique: { table: "runs", columns: ["id"] } });
        created.push(row.id);
        rows.set(row.id, { id: row.id, state: "queued", metrics: null, archivedAt: null });
        if (launch) launches.set(row.id, readLaunchBody(launch.body));
        return { id: row.id };
      },
    },
    agents: { revision: async (id) => ({ id, body: { instructions: "Answer.", learning: setting, ...(sourceBinding ? { sourceSync: sourceBinding } : {}) } }) },
    runOfOrigin: async () => undefined,
    // No team, and no message that gave a run anything (given-place.ts).
    triggers: { all: async () => [] },
    commands: async () => [],
    command: async (runId, command) => (commands.push([runId, command.kind]), { id: `c-${commands.length}`, runId, ...command }),
  };
  const logs = [];
  const gateOf = (now = Date.now, revisionId = "rev") => promotionGate({ store, shown: async () => secretsShown([]), agentId: "a", runId: "now", revisionId, launch: { input: { question: "Now" }, title: "", place: { mode: "runner" }, caller: CALLER, learning: LEARNING }, context: ctx, log: (line) => logs.push(line), now, ...(newest ? { newest: typeof newest === "function" ? newest : async () => newest } : {}), ...(champion ? { champion } : {}) });
  return { learning, created, commands, logs, gateOf, rows, launches, store };
}

// Review on #2644 (two challengers): two claims of different revisions of one workflow at once both read no revision
// replaying; the challenger is reserved before any replay run starts, the rival check in the same guarded write, so only
// one revision replays and only its runs start.
test("two revisions claimed at once: one challenger reserved, one set of replay runs", async () => {
  const older = flowOf();
  const newer = older.replace("Answer.", "Answer, revision two.");
  const { learning, created, logs, gateOf } = await replayStoreOf({ newest: workflowDigest({ workflow: newer }) });
  const gate = gateOf();
  const both = await Promise.all([gate({ name: "answer", workflow: older }, workflowDigest({ workflow: older })), gate({ name: "answer", workflow: newer }, workflowDigest({ workflow: newer }))]);
  assert.deepEqual(both, [undefined, undefined], "neither serves while it replays");
  const replaying = (await promotionsOf(learning, "a")).filter((one) => one.decided === "replaying");
  assert.equal(replaying.length, 1, `one challenger: ${JSON.stringify(await promotionsOf(learning, "a"))}\n${logs.join("\n")}`);
  assert.equal(created.length, 6, "only the reserved challenger's replay runs start");
  assert.deepEqual([...created].sort(), [...replaying[0].runs].sort(), "the runs started are the ones its record reserved");
});

// Review on run tool denies: a run whose start denied tools (RunCreate tool_settings) is outside learning, so a check's
// inputs never include it: its replay would run that caller's input with the tools the caller denied. (A claim of such a
// run never reaches the gate: its launch has no learning start, so nothing is laid for it.)
test("a check passes over the inputs of runs whose start denied tools", async () => {
  const flow = flowOf();
  const digest = workflowDigest({ workflow: flow });
  const open = await replayStoreOf({ newest: digest, learning: { serve_after: 4 }, denied: [0, 2] });
  assert.equal(await open.gateOf()({ name: "answer", workflow: flow }, digest), undefined);
  const [record] = (await promotionsOf(open.learning, "a")).filter((one) => one.decided === "replaying");
  assert.deepEqual([...record.inputs].sort(), ["graded-1", "graded-3", "graded-4", "graded-5"], "graded-0 and graded-2 denied tools at their start");
  assert.equal(open.created.length, 4);
  for (const id of open.created) assert.equal(open.launches.get(id).toolSettings, undefined, `replay ${id} denies nothing`);
});

test("a check passes over the inputs of runs that hold where a person is, and of those it can't tell of", async () => {
  const flow = flowOf();
  const digest = workflowDigest({ workflow: flow });
  const { learning, created, gateOf, store } = await replayStoreOf({ newest: digest, learning: { serve_after: 4 } });
  await store.settings.putIfAbsent("run_holds_place:graded-1", true);
  store.commands = async (id) => (id === "graded-4" ? Promise.reject(new Error("unreadable")) : []);
  assert.equal(await gateOf()({ name: "answer", workflow: flow }, digest), undefined);
  const [record] = (await promotionsOf(learning, "a")).filter((one) => one.decided === "replaying");
  assert.deepEqual([...record.inputs].sort(), ["graded-0", "graded-2", "graded-3", "graded-5"]);
  assert.equal(created.length, 4);
});

// Chain13 (11-15): each draft that came while the previous one's replay ran cancelled it, so no draft after the second got
// a verdict. A running check finishes: a newer revision that comes meanwhile waits, recording nothing (no queue: S3a,
// promote once), sends no cancel and starts no run; a claim pinned to an older commit lays an older revision and starts
// nothing either.
test("a revision that comes while another is checked waits, recording nothing and cancelling nothing; an older claim's revision starts nothing", async () => {
  const flow = flowOf();
  const [two, three, four] = ["two", "three", "four"].map((n) => flow.replace("Answer.", `Answer, revision ${n}.`));
  const [TWO, THREE, FOUR] = [two, three, four].map((text) => workflowDigest({ workflow: text }));
  const at = new Date().toISOString();
  const running = { workflow: "answer", digest: TWO, at, decided: "replaying", reason: "checking", runs: ["r-0", "r-1"], inputs: ["graded-0", "graded-1"], replay_id: "check-two", check: { compile_after: 20, agree_min: 0.8, alone_min: 0.7, attempt: 1 } };
  const rows = [{ id: "r-0", state: "running", metrics: null, archivedAt: null }, { id: "r-1", state: "queued", metrics: null, archivedAt: null }];
  const first = await replayStoreOf({ rows, records: [running], newest: THREE });
  assert.equal(await first.gateOf()({ name: "answer", workflow: three }, THREE), undefined, "it does not serve while it waits");
  assert.deepEqual((await promotionsOf(first.learning, "a")).map(({ digest, decided }) => [digest, decided]), [[TWO, "replaying"]], first.logs.join("\n"));
  assert.ok(first.logs.some((line) => line.includes(`answer at ${THREE} waits: ${TWO} is being checked (one check at a time)`)), first.logs.join("\n"));
  assert.deepEqual([first.created, first.commands], [[], []], "no check run started, none cancelled");
  // Revision four lands; a claim pinned to revision three's commit lays three: not the newest, nothing recorded or started.
  const second = await replayStoreOf({ rows, records: [running], newest: FOUR });
  assert.equal(await second.gateOf()({ name: "answer", workflow: three }, THREE), undefined);
  assert.deepEqual((await promotionsOf(second.learning, "a")).map(({ digest, decided }) => [digest, decided]), [[TWO, "replaying"]], second.logs.join("\n"));
  assert.deepEqual([second.created, second.commands], [[], []]);
});

// Review on #2970 (Greptile P1), on the check path: a claim paused after reading an older main (revision three) as the
// newest starts nothing once a claim that read the newer main (four) began four's check meanwhile: one check at a time,
// in the reservation's guarded write, so four's check stands and three is never checked.
test("a claim paused after its newest check never starts a check once a later claim began the newer revision's", async () => {
  const flow = flowOf();
  const [three, four] = ["three", "four"].map((n) => flow.replace("Answer.", `Answer, revision ${n}.`));
  const [THREE, FOUR] = [three, four].map((text) => workflowDigest({ workflow: text }));
  // The folder's main as each claim's newest check reads it; three's claim pauses right after its read.
  let main = THREE;
  let reached;
  let release;
  const paused = new Promise((resolve) => (reached = resolve));
  const gateOpen = new Promise((resolve) => (release = resolve));
  let hold = true;
  const newest = async () => {
    const read = main;
    if (hold) {
      hold = false;
      reached();
      await gateOpen;
    }
    return read;
  };
  const store = await replayStoreOf({ newest });
  const stale = store.gateOf()({ name: "answer", workflow: three }, THREE);
  await paused;
  main = FOUR;
  assert.equal(await store.gateOf()({ name: "answer", workflow: four }, FOUR), undefined, "four is checked before it serves");
  const started = [...store.created];
  release();
  assert.equal(await stale, undefined);
  const records = await promotionsOf(store.learning, "a");
  const said = `${JSON.stringify(records.map(({ digest, decided }) => [digest, decided]))}\n${store.logs.join("\n")}`;
  assert.deepEqual(records.map(({ digest, decided }) => [digest, decided]), [[FOUR, "replaying"]], said);
  assert.equal(started.length, 6, said);
  assert.deepEqual([store.created, store.commands], [started, []], "the paused claim started nothing and cancelled nothing");
});

// Review on #2970 (Greptile P1, "running replay can be forgotten"), on the check path: a champion, revision A being
// checked, then several drafts, each the agent's newest in turn: each waits and records nothing (no queue), no second
// check starts while A's runs run, and once they end A's verdict lands and the newest draft is checked next.
test("drafts that come while a check runs wait: no second check starts while its runs run, and its verdict lands", async () => {
  const flow = flowOf();
  const a = flow.replace("Answer.", "Answer, revision A.");
  const A = workflowDigest({ workflow: a });
  const at = new Date().toISOString();
  const champion = { workflow: "answer", digest: "champion", at, decided: "promote", agent_digest: agentDigest(revision), reason: "promoted", commit: "commit-champion", check: { compile_after: 20, agree_min: 0.8, alone_min: 0.7, attempt: 1, n: 6, agreed: 6, alone: 6 } };
  const running = { workflow: "answer", digest: A, at, decided: "replaying", reason: "checking", runs: ["r-0", "r-1"], inputs: ["graded-0", "graded-1"], replay_id: "check-a", commit: "commit-a", check: { compile_after: 20, agree_min: 0.8, alone_min: 0.7, attempt: 1 } };
  const rows = ["r-0", "r-1"].map((id, i) => ({ id, state: "running", metrics: null, archivedAt: null, launch: { input: { question: `Question ${i}` }, title: `Question ${i}`, place: { mode: "runner" }, caller: CALLER, replay: { of: `graded-${i}`, workflow: "answer", digest: A } } }));
  let main = A;
  const store = await replayStoreOf({ rows, records: [champion, running], newest: async () => main, champion: async (name, commit) => (name === "answer" && commit === "commit-a" ? { name: "answer", workflow: a } : undefined) });
  const gate = store.gateOf();
  const drafts = Array.from({ length: 6 }, (_, i) => flow.replace("Answer.", `Answer, draft ${i}.`));
  for (const text of drafts) {
    main = workflowDigest({ workflow: text });
    await gate({ name: "answer", workflow: text }, main);
  }
  const last = { name: "answer", workflow: drafts.at(-1) };
  let records = await promotionsOf(store.learning, "a");
  assert.deepEqual(records.map(({ digest, decided }) => [digest, decided]), [["champion", "promote"], [A, "replaying"]], "the drafts waited, recording nothing");
  assert.deepEqual(store.created, [], `no second check while A's runs run: ${store.logs.slice(-3).join("\n")}`);
  await gate(last, main);
  assert.deepEqual([store.created, store.commands], [[], []], "the newest draft's next claim still waits");
  // A's runs end (each handed back): its verdict lands, then the newest draft is checked next.
  for (const row of store.rows.values()) if (row.id.startsWith("r-")) Object.assign(row, { state: "ended", costUsd: 0.01, metrics: { path: "replay", replay: { outcome: "handed_back" } } });
  await gate(last, main);
  records = await promotionsOf(store.learning, "a");
  assert.equal(promotionOf(records, "answer", A)?.decided, "hold", `A's verdict lands, handed back on both: ${store.logs.slice(-4).join("\n")}`);
  assert.deepEqual([promotionOf(records, "answer", main)?.decided], ["replaying"]);
  assert.equal(store.created.length, 6, "the newest draft's check runs start");
});

// Only the agent's newest revision is checked: a claim pinned to a revision with no record that is not the newest starts
// nothing, with other workflows' records kept or none; the newest one with no record is checked.
test("a revision with no record that is not the agent's newest starts no check", async () => {
  const flow = flowOf();
  const [three, four] = ["three", "four"].map((n) => flow.replace("Answer.", `Answer, revision ${n}.`));
  const [THREE, FOUR] = [three, four].map((text) => workflowDigest({ workflow: text }));
  const at = new Date().toISOString();
  const others = Array.from({ length: 4 }, (_, i) => ({ workflow: "other", digest: `other-${i}`, at, decided: "hold", reason: "held" }));
  for (const records of [others, []]) {
    const store = await replayStoreOf({ records, newest: FOUR });
    assert.equal(await store.gateOf()({ name: "answer", workflow: three }, THREE), undefined);
    assert.equal(promotionOf(await promotionsOf(store.learning, "a"), "answer", THREE), undefined, store.logs.join("\n"));
    assert.deepEqual(store.created, []);
    await store.gateOf()({ name: "answer", workflow: four }, FOUR);
    assert.equal(promotionOf(await promotionsOf(store.learning, "a"), "answer", FOUR)?.decided, "replaying", store.logs.join("\n"));
  }
});

// A check's label is the agent's own recorded answer: a run a learned workflow answered alone (path workflow) has none
// of the agent's, so it is never a check input. With only those, the check waits.
test("runs a workflow answered alone are no check input; the agent's own completed runs each get a check run", async () => {
  const text = flowOf();
  const digest = workflowDigest({ workflow: text });
  const served = await replayStoreOf({ path: "workflow" });
  assert.equal(await served.gateOf()({ name: "answer", workflow: text }, digest), undefined, "nothing to check it on: it never serves");
  assert.deepEqual([await promotionsOf(served.learning, "a"), served.created], [[], []]);
  assert.ok(served.logs.some(line => line.includes("0 of 6")));
  const { learning, created, logs, gateOf } = await replayStoreOf({ path: "agent" });
  assert.equal(await gateOf()({ name: "answer", workflow: text }, digest), undefined, "it does not serve while it is checked");
  const record = (await promotionsOf(learning, "a")).at(-1);
  assert.deepEqual([record.decided], ["replaying"], `${JSON.stringify(record)}\n${logs.join("\n")}`);
  assert.deepEqual([...record.inputs].sort(), Array.from({ length: 6 }, (_, i) => `graded-${i}`), "every completed run of the agent's own is an input");
  assert.deepEqual([...created].sort(), [...record.runs].sort());
  assert.match(record.replay_id, /^[0-9a-f-]{36}$/, "the reservation mints the replay's id");
});

// Review on #3914 (tenancy): a check's inputs are the agent's own runs. Its audit hold's disagreeing shadow runs are read
// by bare id, so one that names another agent's run (a record no write of the agent's makes) never makes that run an input.
test("an audit hold naming another agent's run never makes it a check input: only the agent's own shadow run is one", async () => {
  const text = flowOf();
  const digest = workflowDigest({ workflow: text });
  const shadow = (id, agentId) => ({ id, agentId, state: "ended", metrics: { path: "agent" }, archivedAt: null, launch: { input: { question: id }, title: id, place: { mode: "runner" }, caller: CALLER, learning: LEARNING } });
  const disagreed = (run) => ({ run, served: `served-${run}`, input: run, agent: "the agent's", draft: "the workflow's" });
  const hold = { workflow: "answer", digest: "d-held", at: new Date(0).toISOString(), decided: "hold", reason: "its audits disagreed with the agent on 2 of 2",
    audit: { window: 2, disagree: 2, rows: 2, disagreements: [disagreed("audit.own"), disagreed("audit.other")] } };
  const { learning, logs, gateOf } = await replayStoreOf({ graded: 2, rows: [shadow("audit.own", "a"), shadow("audit.other", "b")], records: [hold] });
  assert.deepEqual((await promotionsOf(learning, "a")).map((one) => one.digest), ["d-held"], "the audit hold is the agent's record");
  assert.equal(await gateOf()({ name: "answer", workflow: text }, digest), undefined);
  const record = (await promotionsOf(learning, "a")).at(-1);
  assert.equal(record.decided, "replaying", `${JSON.stringify(record)}\n${logs.join("\n")}`);
  assert.deepEqual([...record.inputs].sort(), ["audit.own", "graded-0", "graded-1"], "the agent's own runs and its own shadow, never another agent's");
});

// The check's inputs: the agent's last compile_after completed runs (its definition's), newest first, never the claimed
// run or an archived one; one with an uploaded file is one of them but has no input a replay can run, so it is left out.
test("a check picks the inputs of the agent's last compile_after completed runs, newest first: never the claimed run, an archived one or one with a file", async () => {
  const text = flowOf();
  const digest = workflowDigest({ workflow: text });
  const { learning, logs, gateOf, rows, launches } = await replayStoreOf({ graded: 25, learning: { compile_after: 10 } });
  const newest = (id, launch, row = {}) => {
    rows.set(id, { id, state: "ended", metrics: { path: "agent" }, archivedAt: null, ...row });
    launches.set(id, { input: { question: id }, title: id, place: { mode: "runner" }, caller: CALLER, learning: LEARNING, ...launch });
  };
  newest("archived", {}, { archivedAt: 1 });
  newest("with-file", { files: ["file-1"] });
  newest("now", {});
  assert.equal(await gateOf()({ name: "answer", workflow: text }, digest), undefined);
  const record = (await promotionsOf(learning, "a")).at(-1);
  assert.equal(record.decided, "replaying", `${JSON.stringify(record)}\n${logs.join("\n")}`);
  assert.deepEqual(record.inputs, Array.from({ length: 9 }, (_, i) => `graded-${24 - i}`), "with-file and the newest 9 graded ones: the 10 last, the file's left out");
  assert.equal(record.reason, "checking it on 9 inputs of the agent's last 10 completed runs against its own answers");
  assert.deepEqual(record.check, { compile_after: 10, agree_min: 0.8, alone_min: 0.7, attempt: 1 }, "the bar its definition says now");
  assert.equal(record.held_on, undefined, "a check owes nothing");
});

// Review on #3032 (PRRT_kwDOUmdVMs64I-7V): the agent's own runs are picked before anything limits the read. After more
// served runs than one page of the agent's runs holds, the agent's answers are still the check's inputs: never pushed out
// of the window (which would leave the check nothing to run on, though the agent's runs are there).
test("after 250 runs its workflow served, a check still finds the agent's last compile_after runs as its inputs", async () => {
  const text = flowOf(undefined);
  const digest = workflowDigest({ workflow: text });
  const { learning, logs, gateOf, rows, launches } = await replayStoreOf({ graded: 8, learning: { compile_after: 5 } });
  for (let i = 0; i < 250; i++) {
    rows.set(`served-${i}`, { id: `served-${i}`, state: "ended", metrics: { path: "workflow", workflow: "answer", workflow_digest: "older" }, archivedAt: null });
    launches.set(`served-${i}`, { input: { question: `Served ${i}` }, title: `Served ${i}`, place: { mode: "runner" }, caller: CALLER, learning: LEARNING });
  }
  assert.equal(await gateOf()({ name: "answer", workflow: text }, digest), undefined, "it does not serve while it is checked");
  const record = (await promotionsOf(learning, "a")).at(-1);
  assert.deepEqual([record.decided], ["replaying"], `${JSON.stringify(record)}\n${logs.join("\n")}`);
  assert.deepEqual(record.inputs, ["graded-7", "graded-6", "graded-5", "graded-4", "graded-3"], "the agent's own 5 newest, newest first");
});

// Review on #2644 (expired replays): a replay decided past REPLAY_DEADLINE_MS with a run still at work cancels that run as
// its decision is kept: what it would go on to spend is never read.
test("a replay decided past its deadline cancels its runs still at work", async () => {
  const text = flowOf();
  const digest = workflowDigest({ workflow: text });
  const { REPLAY_DEADLINE_MS } = await import("../dist/runner/promotion.js");
  const replayRun = (i, state) => ({ id: `replay-${i}`, state, metrics: state === "ended" ? { path: "replay", replay: { of: `graded-${i}`, outcome: "answered" } } : null, archivedAt: null, costUsd: state === "ended" ? 0.01 : null,
    launch: { input: { question: `Question ${i}` }, title: "", place: { mode: "runner" }, caller: CALLER, learning: LEARNING, replay: { of: `graded-${i}`, workflow: "answer", digest } } });
  const given = [...Array.from({ length: 5 }, (_, i) => replayRun(i, "ended")), replayRun(5, "working")];
  const at = new Date(0).toISOString();
  const { learning, commands, logs, gateOf } = await replayStoreOf({ rows: given, records: [{ workflow: "answer", digest, at, decided: "replaying", reason: "replaying", runs: given.map((row) => row.id), commit: "s" }] });
  await gateOf(() => REPLAY_DEADLINE_MS + 60_000)({ name: "answer", workflow: text }, digest);
  const decided = (await promotionsOf(learning, "a")).at(-1);
  assert.notEqual(decided.decided, "replaying", logs.join("\n"));
  assert.deepEqual(commands, [["replay-5", "cancel"]], "the run still at work is cancelled once the decision is kept");
});

// Review on #2644 r3 (replay held before it starts): the challenger's record is reserved before its runs are created. A
// claim of the same digest that reads the record in between finds runs that do not exist yet: they are not ended, so it
// decides nothing; the runs, once created, replay and are scored.
test("a second claim between the reservation and its runs' creation decides nothing: the reserved runs are pending", async () => {
  const text = flowOf();
  const digest = workflowDigest({ workflow: text });
  let release;
  const held = new Promise((resolve) => (release = resolve));
  let first = true;
  const { learning, created, logs, gateOf } = await replayStoreOf({ creating: async () => { if (first) { first = false; await held; } } });
  const gate = gateOf();
  const launching = gate({ name: "answer", workflow: text }, digest);
  // The first claim reserved and is creating its first run; the second claim reads the record now.
  while ((await promotionsOf(learning, "a")).length === 0) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await gate({ name: "answer", workflow: text }, digest), undefined, "the second claim does not serve it");
  release();
  assert.equal(await launching, undefined);
  const record = (await promotionsOf(learning, "a")).at(-1);
  assert.equal(record.decided, "replaying", `never held on zero inputs: ${JSON.stringify(record)}\n${logs.join("\n")}`);
  assert.deepEqual([...created].sort(), [...record.runs].sort(), "every reserved run was created");
});

/** A replaying record reserved at time 0 for six replay runs on graded-0..5, `made` of them created (ended, answered). */
async function reservedOf({ made = 0, raced = [] } = {}) {
  const text = flowOf();
  const digest = workflowDigest({ workflow: text });
  const ids = Array.from({ length: 6 }, (_, i) => `replay-${i}`);
  const given = ids.slice(0, made).map((id, i) => ({ id, state: "ended", metrics: { path: "replay", replay: { of: `graded-${i}`, outcome: "answered" } }, archivedAt: null, costUsd: 0.01,
    launch: { input: { question: `Question ${i}` }, title: "", place: { mode: "runner" }, caller: CALLER, learning: LEARNING, replay: { of: `graded-${i}`, workflow: "answer", digest } } }));
  // Its launch, chosen when it was reserved (PromotionRecord.launch): what a later claim creates its missing runs from.
  const launch = { revision: "rev", body: { input: null, title: "", place: { mode: "runner" }, caller: CALLER, learning: LEARNING } };
  const record = { workflow: "answer", digest, at: new Date(0).toISOString(), decided: "replaying", reason: "replaying", runs: ids, inputs: ids.map((_, i) => `graded-${i}`), launch, commit: "s" };
  return { text, digest, ids, ...(await replayStoreOf({ rows: given, records: [record], raced })) };
}

test("reserved replay runs not created yet are pending until their launch grace: nothing decided, nothing started", async () => {
  const { text, digest, learning, created, logs, gateOf } = await reservedOf({ made: 2 });
  assert.equal(await gateOf(() => 1_000)({ name: "answer", workflow: text }, digest), undefined);
  assert.equal((await promotionsOf(learning, "a")).at(-1).decided, "replaying", logs.join("\n"));
  assert.deepEqual(created, [], "the claim that reserved them is still creating them");
});

// An interrupted launch (the reserving claim crashed, or a create failed) is recovered: a claim past the launch grace
// creates each reserved run still missing, under its reserved id, on the graded input the record names for it. A run
// another claim created at once is left to it.
test("an interrupted launch is recovered: a later claim creates the reserved runs still missing, under their ids", async () => {
  const { REPLAY_LAUNCH_GRACE_MS } = await import("../dist/runner/promotion.js");
  const { LEARNING_CHILD_MS } = await import("../dist/learning-work.js");
  const { text, digest, ids, learning, created, logs, gateOf, launches } = await reservedOf({ made: 2, raced: ["replay-3"] });
  assert.equal(await gateOf(() => REPLAY_LAUNCH_GRACE_MS + 1_000)({ name: "answer", workflow: text }, digest), undefined, logs.join("\n"));
  assert.deepEqual(created, [ids[2], ids[4], ids[5]], "the missing ones, the raced one left to the claim that made it");
  for (const id of created) assert.deepEqual(launches.get(id).replay, { of: `graded-${id.at(-1)}`, workflow: "answer", digest, deadlineAt: REPLAY_LAUNCH_GRACE_MS + 1_000 + LEARNING_CHILD_MS }, "on the input the record names for it, its deadline from its start");
  assert.equal((await promotionsOf(learning, "a")).at(-1).decided, "replaying");
  assert.ok(!logs.some((line) => line.includes("could not be read")), logs.join("\n"));
});

// Review on #2644 r5 (older workflows still answer): who serves is the champion, read at each run's claim (championOf),
// never a digest's own old record. A run queued on revision A (its seed holds A) and claimed after B was promoted is
// served by B; once B is held (its graded runs), by the agent. A run already executing on A (an earlier claim of it
// served or handed back with A, its WORKFLOW_FIRST entry) keeps A.
const revision = { body: { instructions: "Answer." } };
const agents = { revision: async () => revision };
async function twoChampionsOf({ held = false, kept } = {}) {
  const learning = learningRowsOf();
  const a = { name: "answer", workflow: flowOf() };
  const b = { name: "answer", workflow: a.workflow.replace("Answer.", "Answer, revision B.") };
  const [da, db] = [workflowDigest(a), workflowDigest(b)];
  const at = (n) => new Date(n * 1000).toISOString();
  await recordPromotion(learning, "a", { workflow: "answer", digest: da, at: at(1), decided: "promote", agent_digest: agentDigest(revision), reason: "promoted", commit: "commit-a" }, () => true);
  await recordPromotion(learning, "a", { workflow: "answer", digest: db, at: at(2), decided: "promote", agent_digest: agentDigest(revision), reason: "promoted", commit: "commit-b" }, () => true);
  if (held) await recordPromotion(learning, "a", { workflow: "answer", digest: db, at: at(3), decided: "hold", reason: "held on its graded runs" }, () => true);
  const texts = new Map([["commit-a", a], ["commit-b", b]]);
  const logs = [];
  const gate = promotionGate({ store: { learning, agents, settings: { get: async () => undefined }, runs: { get: async () => undefined } }, agentId: "a", runId: "queued", revisionId: "rev", launch: { input: { question: "Q" }, title: "", place: { mode: "runner" }, caller: CALLER, learning: LEARNING }, context: ctx, log: (line) => logs.push(line),
    champion: async (name, commit) => (texts.get(commit)?.name === name ? texts.get(commit) : undefined), ...(kept ? { kept: async () => kept } : {}) });
  return { gate, a, b, da, db, logs };
}

test("A promoted, then B: a run queued on A and claimed now is served by B, the champion", async () => {
  const { gate, a, b, da, logs } = await twoChampionsOf();
  const got = await gate(a, da);
  assert.equal(got?.workflow.workflow, b.workflow, `B serves, never A's old promote record: ${logs.join("\n")}`);
  assert.equal((await gate.champion(a, da))?.workflow, b, "the champion alone, for a revision that does not take the input: B too");
});

test("A promoted, then B, then B held: a run queued on A is the agent's, never A's", async () => {
  const { gate, a, da, logs } = await twoChampionsOf({ held: true });
  assert.equal(await gate(a, da), undefined, `the champion is held: the agent takes it: ${logs.join("\n")}`);
  assert.equal(await gate.champion(a, da), undefined);
});

test("a run already executing on A (an earlier claim of it served A) keeps A after B is promoted, and after B is held", async () => {
  for (const held of [false, true]) {
    const { gate, a, da, logs } = await twoChampionsOf({ held, kept: { workflow: "answer", digest: workflowDigest({ workflow: flowOf() }), outcome: "answered" } });
    assert.equal((await gate(a, da))?.workflow, a, `it keeps the revision it started on: ${logs.join("\n")}`);
  }
  // Executing on B (it served B's text in place of a laid A), re-claimed once B is held: still B.
  const { gate, a, b, da, db, logs } = await twoChampionsOf({ held: true, kept: { workflow: "answer", digest: workflowDigest({ workflow: flowOf().replace("Answer.", "Answer, revision B.") }), outcome: "handed_back" } });
  assert.equal((await gate(a, da))?.workflow.workflow, b.workflow, `${db}: ${logs.join("\n")}`);
});

// Review on #3032 r4 (PRRT_kwDOUmdVMs64MQC5): a check's disagreement texts are redacted whole, then cut: a saved secret that
// straddles the cut at CHECK_TEXT_MAX never leaves its prefix in the record (cut first, the redactor no longer matched it).
test("a saved secret straddling the cut of a disagreement text leaves no part of it in the record or the promotions read", async () => {
  const { decideCheck } = await import("../dist/runner/promotion.js");
  const { CHECK_TEXT_MAX, promotionsShown } = await import("../dist/learn/promote.js");
  const secret = ["Zq81Trb", "N4wX7cV", "2mKp09L", "dHy5aEg", "3UfJxQ"].join("");
  const straddling = (what) => `${what} `.repeat(300).slice(0, CHECK_TEXT_MAX - 20) + secret + " and then more words after it";
  const { learning, logs } = await replayStoreOf({ graded: 0 });
  const shown = secretsShown([secret]);
  const row = { of: "r-1", input: straddling("input"), agent: straddling("agent"), outcome: "answered", answer: straddling("draft") };
  const handed = { of: "r-2", input: "short", agent: "x", outcome: "handed_back", answer: null, escalated: straddling("escalated") };
  const read = { rows: [row, handed], cost: 0, outcomes: { answered: 1, handed_back: 1, skipped_write: 0, failed: 0 }, unstarted: 0 };
  const bar = { compile_after: 5, agree_min: 0.8, alone_min: 0.7, attempt: 1 };
  const deps = { store: { learning }, agentId: "a", runId: "now", revisionId: "rev", launch: {}, context: ctx, log: (line) => logs.push(line), shown: async () => shown };
  const decided = await decideCheck(deps, "answer", "dig", bar, read, () => true, {});
  assert.equal(decided.record.decided, "hold", JSON.stringify(decided.record));
  const everyText = (value) => (typeof value === "string" ? [value] : Array.isArray(value) ? value.flatMap(everyText) : value && typeof value === "object" ? Object.values(value).flatMap(everyText) : []);
  const leaks = (texts) => texts.filter((text) => { for (let i = 0; i + 8 <= secret.length; i++) if (text.includes(secret.slice(i, i + 8))) return true; return false; });
  const stored = (await promotionsOf(learning, "a")).at(-1);
  assert.ok(stored.check.disagreements.length >= 2, JSON.stringify(stored.check));
  assert.deepEqual(leaks(everyText(stored.check.disagreements)), [], "the stored disagreements");
  assert.deepEqual(leaks(everyText(promotionsShown([stored], shown))), [], "the promotions read");
});


test("a moved project's replay check refuses before reservation or auxiliary admission without changing learning", async () => {
  const sourceBinding = { id: "a".repeat(64), snapshot: "b".repeat(64), project: "b".repeat(64), configuration: "c".repeat(64) };
  const f = await replayStoreOf({ sourceBinding });
  const text = flowOf(), digest = workflowDigest({ workflow: text });
  assert.equal(await f.gateOf()({ name: "answer", workflow: text }, digest), undefined);
  assert.deepEqual(f.created, []); assert.deepEqual(await promotionsOf(f.learning, "a"), []);
  assert.match(f.logs.join("\n"), /project placement/i);
});

// Review on #4296 (PRRT_kwDOUmdVMs69KOTl): two claims at once. Claim B reads `answer` promoted (servingNow), claim A then
// writes the correction hold, then B's correction read finds that hold. B serves nothing: the digest's newest record is no
// longer the promotion B read, so the run is the agent's. Driven deterministically: the promotions read that follows
// servingNow's (the gate's third: decide, servingNow, then the correction's) first lands A's hold.
test("a correction hold another claim writes between this claim's champion read and its correction read: this run is not served", async () => {
  const { CORRECTED_HOLD } = await import("../dist/runner/promotion.js");
  const learning = learningRowsOf();
  const flow = { name: "answer", workflow: flowOf() };
  const digest = workflowDigest(flow);
  const at = (n) => new Date(n * 1000).toISOString();
  await recordPromotion(learning, "a", { workflow: "answer", digest, at: at(1), decided: "promote", agent_digest: agentDigest(revision), reason: "promoted", commit: "commit-a" }, () => true);
  // A correction merged after the promotion: the one A's claim held it for.
  learning.saves = async () => ({ saves: [{ version: 2, id: "save-2", at: 2_000, by: { person: "correction", file: "corrections.md" }, reason: "the owner's correction", files: ["corrections.md"], mergeKey: null }], more: false });
  const records = learning.records;
  let reads = 0;
  learning.records = async (agentId, kind) => {
    if (kind === "promotion" && ++reads === 3) await recordPromotion(learning, "a", { workflow: "answer", digest, at: at(3), decided: "hold", reason: `${CORRECTED_HOLD}; claim A's`, commit: "commit-a" }, () => true);
    return records(agentId, kind);
  };
  const logs = [];
  const gate = promotionGate({ store: { learning, agents, settings: { get: async () => undefined }, runs: { get: async () => undefined } }, shown: async () => secretsShown([]), agentId: "a", runId: "claim-b", revisionId: "rev", launch: { input: { question: "Q" }, title: "", place: { mode: "runner" }, caller: CALLER, learning: LEARNING }, context: ctx, log: (line) => logs.push(line) });
  const got = await gate(flow, digest);
  assert.ok(reads >= 3, `the gate read the promotions ${reads} times: ${logs.join("\n")}`);
  assert.equal(got, undefined, `claim B is not served once A's hold landed after B read the promotion: ${logs.join("\n")}`);
  assert.deepEqual((await promotionsOf(learning, "a")).map(({ decided }) => decided), ["promote", "hold"], "B writes no second record");
});

test("a promotion without the check digest waits for one check before either serving path uses it", async () => {
  const { toolFlowsFor } = await import("../dist/runner/promotion.js");
  const flow = { name: "answer", workflow: flowOf() }, digest = workflowDigest(flow);
  const w = await replayStoreOf({ learning: { serve_after: 2 }, graded: 2, records: [{ workflow: flow.name, digest, at: new Date(0).toISOString(), decided: "promote", reason: "Checked." }] });
  const deps = { store: w.store, agentId: "a", revisionId: "rev", log() {} };
  for (const row of w.rows.values()) row.revisionId = "rev";
  assert.deepEqual(await toolFlowsFor(deps, {}, [flow], {}), []);
  assert.equal(await w.gateOf()(flow, digest), undefined);
  assert.equal(await w.gateOf()(flow, digest), undefined);
  assert.equal(w.created.length, 2, w.logs.join("\n"));
  assert.equal((await promotionsOf(w.learning, "a")).filter(one => one.decided === "replaying").length, 1);
});

for (const [change, patch] of Object.entries({
  instructions: { instructions: "Answer briefly." }, tools: { tools: ["web_search"] },
  permission: { toolSettings: { email_send: { permission: "ask" } } },
})) test(`changed ${change} requires a full window of matching agent inputs`, async t => {
  const flow = { name: "answer", workflow: flowOf() }, digest = workflowDigest(flow);
  const w = await replayStoreOf({ graded: 3 });
  const body = { instructions: "Answer.", tools: ["email_send"], toolSettings: { email_send: { permission: "allow" } }, learning: { serve_after: 2 } };
  const { store } = await storeOn(t);
  await store.agents.create({ id: "a", name: "Agent" }, { id: "old", kind: "agentic", body });
  await store.agents.addRevision({ id: "rev", agentId: "a", kind: "agentic", body: { ...body, ...patch } });
  w.store.agents = store.agents;
  await recordPromotion(w.learning, "a", { workflow: flow.name, digest, at: new Date(0).toISOString(), decided: "promote", reason: "Checked.", agent_digest: agentDigest(await store.agents.revision("old")) }, () => true);
  for (const row of w.rows.values()) row.revisionId = "old";
  w.rows.get("graded-0").revisionId = "rev";
  assert.equal(await w.gateOf()(flow, digest), undefined);
  assert.equal(w.created.length, 0);
  w.rows.get("graded-1").revisionId = "rev";
  await w.gateOf()(flow, digest);
  assert.deepEqual((await promotionsOf(w.learning, "a")).at(-1).inputs, ["graded-1", "graded-0"], w.logs.join("\n"));
});

test("an unreadable revision leaves both paths to the agent", async () => {
  const { toolFlowsFor } = await import("../dist/runner/promotion.js");
  const flow = { name: "answer", workflow: flowOf() }, digest = workflowDigest(flow);
  const w = await replayStoreOf({ records: [{ workflow: flow.name, digest, at: new Date(0).toISOString(), decided: "promote", reason: "Checked.", agent_digest: agentDigest(revision) }] });
  w.store.agents.revision = async () => undefined;
  assert.equal(await w.gateOf()(flow, digest), undefined);
  assert.deepEqual(await toolFlowsFor({ store: w.store, agentId: "a", revisionId: "rev", log() {} }, {}, [flow], {}), []);
});

test("an unreadable journal differs from a recording with no actions", async () => {
  const { replayRecordedFor, replayCallsOver } = await import("../dist/runner/promotion.js");
  const store = { readJournal() { throw new Error("unavailable"); }, mcp: { pin: async () => undefined },
    runs: { launch: async () => ({ body: { input: {}, title: "", place: { mode: "runner" } } }) },
    agents: { revision: async id => ({ body: { tools: [id] } }) } };
  for (const tool of ["email_send", "web_search"]) {
    const recording = await replayRecordedFor(store, { replay: { of: "prior" } }, ctx, tool);
    const calls = await replayCallsOver(store, "replay", recording);
    assert.equal(!!calls.actions.unreadable, tool === "email_send");
  }
});

async function recheckOf(t, saves) {
  const flow = { name: "answer", workflow: flowOf() }, digest = workflowDigest(flow);
  const w = await replayStoreOf({ graded: 0, records: [{ workflow: flow.name, digest, at: new Date(0).toISOString(), decided: "promote", reason: "Checked." }] });
  const { store } = await storeOn(t);
  for (const id of ["first", "second", "third"]) {
    const revision = { id, kind: "agentic", body: { instructions: `Use the ${id} format.`, learning: { draft_after: 1, serve_after: 2 } } };
    if (id === "first") await store.agents.create({ id: "a", name: "Agent" }, revision);
    else await store.agents.addRevision({ ...revision, agentId: "a" });
  }
  w.store.agents = store.agents;
  const add = (revisionId) => {
    const id = `input-${w.rows.size}`;
    w.rows.set(id, { id, revisionId, state: "ended", metrics: { path: "agent" }, archivedAt: null });
    w.launches.set(id, { input: { question: "Ready?" }, title: "Ready", place: { mode: "runner" }, caller: CALLER, learning: LEARNING });
    return id;
  };
  for (const id of saves) add(id);
  const claim = (id = "first") => w.gateOf(Date.now, id)(flow, digest);
  return { ...w, claim, add, digest, latest: async () => (await promotionsOf(w.learning, "a")).at(-1) };
}

test("a recheck reads at most one page on every start with older definitions", async t => {
  const w = await recheckOf(t, ["first", "first", ...Array(500).fill("second")]);
  const { launch, list } = w.store.runs;
  for (let turn = 0; turn < 3; turn++) {
    let reads = 0;
    const limits = [];
    w.store.runs.launch = id => { reads++; return launch(id); };
    w.store.runs.list = query => { limits.push(query.limit); return list(query); };
    assert.equal(await w.claim(), undefined);
    assert.ok(reads <= 200, `${reads} launches read`);
    assert.deepEqual(limits, [200]);
    assert.equal(w.created.length, 0);
  }
});

test("a recheck fills its window past a run with files", async t => {
  const w = await recheckOf(t, ["first", "first", "first"]);
  w.launches.get("input-1").files = ["upload"];
  await w.claim();
  assert.deepEqual((await w.latest()).inputs, ["input-2", "input-0"], w.logs.join("\n"));
});

test("a waiting recheck logs the number of fitting independent inputs", async t => {
  const w = await recheckOf(t, ["first", "first", "first", "first"]);
  w.launches.get("input-1").input = { unrelated: true };
  w.rows.get("input-2").metrics.workflow_calls = [{ workflow: "answer", digest: w.digest, caller: "agent", outcome: "answered", usd: 0 }];
  w.launches.get("input-3").files = ["upload"];
  await w.claim();
  assert.equal(w.created.length, 0);
  assert.equal(w.logs.filter(line => /1 of 2 fitting inputs/.test(line)).length, 1, w.logs.join("\n"));
  w.add("first");
  await w.claim();
  assert.deepEqual((await w.latest()).inputs, ["input-4", "input-0"]);
});

test("thirty alternating starts check each of three definitions once on its own full window", async t => {
  const w = await recheckOf(t, []);
  const saves = ["first", "second", "third"];
  const inputs = new Map(saves.map(id => [id, []]));
  const checked = [];
  for (let turn = 0; turn < 30; turn++) {
    const id = saves[turn % saves.length];
    const own = inputs.get(id);
    const served = await w.claim(id);
    const record = await w.latest();
    const expected = agentDigest(await w.store.agents.revision(id));
    if (served) assert.equal(record.agent_digest, expected);
    if (record.decided === "replaying") {
      assert.equal(own.length >= 2, true);
      assert.equal(record.agent_digest, expected);
      assert.deepEqual(record.inputs, own.slice(-2).reverse());
      checked.push(id);
      // Finish this reservation successfully before the next claim.
      await recordPromotion(w.learning, "a", { ...record, decided: "promote", reason: "Checked." }, was => was.replay_id === record.replay_id);
    }
    if (!served) own.push(w.add(id));
  }
  assert.deepEqual(checked, saves);
  assert.equal(w.created.length, 6);
});

test("a claim reserves read exclusions with its own grants before launching any replay", async () => {
  const flow = { name: "answer", workflow: flowOf() }, digest = workflowDigest(flow);
  for (const send of [false, true]) {
    const tools = ["read", "email_read", "calendar_events", "email_search", "ls", ...(send ? ["email_send"] : [])];
    const w = await replayStoreOf({ newest: digest });
    w.store.agents.revision = async id => ({ id, body: { instructions: "Answer.", tools, learning: { serve_after: 6 } } });
    const create = w.store.runs.create;
    const seen = [];
    w.store.runs.create = async (...args) => {
      seen.push((await promotionsOf(w.learning, "a")).at(-1).required);
      return create(...args);
    };
    await w.gateOf()(flow, digest);
    assert.equal(seen.length, 6, w.logs.join("\n"));
    for (const required of seen) {
      assert.equal(required.action, send);
      assert.equal(required.question, false);
      for (const name of tools) assert.equal(required.excluded.includes(name), name !== "email_send", name);
    }
  }
});

for (const [name, before, after, recheck] of [
  ["browser to desktop", { kind: "browser" }, { kind: "desktop" }, true],
  ["exec", { kind: "desktop", exec: true }, { kind: "desktop", exec: false }, true],
  ["surface", { kind: "phone" }, { kind: "phone", surface: "code" }, true],
  ["explicit defaults", { kind: "desktop" }, { kind: "desktop", exec: true, surface: "tools", provider: "other", record: true }, false],
  ["no computer", undefined, { kind: "none" }, false],
]) test(`computer definition governs rechecking for ${name}`, async () => {
  const flow = { name: "answer", workflow: flowOf() }, digest = workflowDigest(flow);
  const def = computer => ({ body: { instructions: "Answer.", computer, learning: { serve_after: 1 } } });
  const w = await replayStoreOf({ graded: 1, records: [{ workflow: flow.name, digest, at: new Date(0).toISOString(),
    decided: "promote", reason: "Checked.", agent_digest: agentDigest(def(before)) }] });
  w.store.agents.revision = async () => def(after);
  assert.equal(!!await w.gateOf()(flow, digest), !recheck);
  assert.equal(w.created.length, Number(recheck));
});

for (const kind of ["other revision", "other operator instructions", "workflow answers"]) test(`a first check limits launches past ${kind}`, async () => {
  const served = kind === "workflow answers", w = await replayStoreOf({ graded: served ? 302 : 300, learning: { serve_after: 2 } });
  const flow = { name: "answer", workflow: flowOf() }, { launch } = w.store.runs;
  let reads = 0;
  w.store.agents.revision = async id => ({ id, body: { instructions: id, learning: { serve_after: 2 } } });
  w.store.runs.launch = id => { reads++; return launch(id); };
  if (served) for (const row of [...w.rows.values()].slice(2)) row.metrics.path = "workflow";
  if (kind === "other operator instructions") for (const launch of w.launches.values()) launch.operatorSystem = "Use metric units.";
  assert.equal(await w.gateOf(Date.now, kind === "other revision" ? "current" : "rev")(flow, workflowDigest(flow)), undefined);
  const records = await promotionsOf(w.learning, "a");
  if (served) assert.deepEqual([records[0]?.inputs, w.created.length], [["graded-1", "graded-0"], 2]);
  else assert.deepEqual([reads, w.created, records], [kind === "other revision" ? 0 : 200, [], []]);
});
