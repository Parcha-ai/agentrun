// A sandbox run resumed on a fresh sandbox after its earlier claim deleted its own (a server's clean stop): the provider
// lists no older computer of the run, so the one fact the later claim has is the run's journal, where the earlier claim's
// pass recorded the computer it made (agentrun.computer.made). The resumed claim's ready line says it's a new sandbox,
// and the conversation holds the server's note from the resume on, once, in the sandbox's words; the first claim gets
// neither. Each claim's sandbox starts at its first tool call that uses it, so each script opens with one. A park keeps
// the sandbox 10 minutes (computer-kept.ts): a resume within them goes on on the same one, what
// it holds outside the run's folder still there, never called new; one after them is told as after a stop. Through the runner, its store and the spec builder pi really uses (adapter-run-spec.ts); the
// sandbox is a loopback stand-in for Docker's (the kind registry is workspace-kinds-fixture.mjs), and the model a script. The store is
// the test run's (store-target.mjs).
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { archilSync, readBackOf, syncingClient } from "@parcha/agentrun-computer";
import { backgroundWatched } from "@parcha/agentrun-kernel/kernel";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { closeOpenSessions, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { dropSchema, freshSchema, onPostgres, PG_URL } from "./store-target.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";

const { openPostgresStore, openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { ARCHIL_API_KEY_ROW, claimComputer } = await import("../dist/workspace/index.js");
const { putSealedKey } = await import("../dist/server-keys.js");
const { saveArchilSettings, storeAgentDisk } = await import("../dist/archil-settings.js");
const { sealColumn, sealedAt } = await import("../dist/store/seal.js");
const { viewOverStore } = await import("../dist/store-view.js");
const { RECONNECT } = await import("../dist/workspace/computer-reconnect.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");
const { journalEntries, journalRecords } = await import("../dist/runner/journal-reader.js");
const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");

const RUN = "run-1";
const SEAL_KEY = Buffer.alloc(32, 7);
const TIMING = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30, interruptBackoffMs: 20 };
after(closeOpenSessions);

/** The sandbox's note, exactly, by what is known of the run's folder: Docker's binds it from this machine, so it is kept, and
 *  found here it may be older than work done on another machine since, so its files are to be checked; a synced one is a
 *  copy of what was last saved; nothing is said of it where the claim did not find it. */
const GONE = "our computer was replaced. The earlier one is gone, with its files and processes.";
const LEFT = {
  kept: "The run folder is kept; anything outside it is gone. Check its files again before relying on them.",
  saved: "The new one starts with the run folder as it was last saved; anything outside it is gone.",
  unknown: "Check its files again before relying on them.",
};
const noteOf = (left) => `AgentRun server note: y${GONE} ${LEFT[left]}`;
const rowOf = (left) => `AgentRun: Y${GONE} ${LEFT[left]}`;
const NOTE = noteOf("kept");
const NOTES = /AgentRun server note: your computer was replaced[^<]*/g;
const READY = "The sandbox is ready: Linux (amd64), from Docker.";
const NEW = `${READY} It's a new sandbox: the one before is gone, with what was on it.`;
const NEW_ONE = `${NEW} The run folder is kept.`;
const ROW = rowOf("kept");
/** A run's sandbox starts at its first tool call that uses it: a bash, or a read of the run's folder. */
const BASH = { call: "bash", args: { command: "true" } };
const READ = { call: "read", args: { path: "notes.md" } };

const until = async (done, what, ms = 60_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

/** Docker's stand-in: each claim's sandbox made over the run's folder it binds, and deleted at its release; it lists only
 *  the sandboxes it holds now, so a claim after a release finds none to let go of. `beforeRelease` is awaited at each
 *  release before the sandbox goes: a test holds a release with it. */
function sandboxes(mount) {
  const held = new Map();
  const made = [];
  const docker = { held, made, beforeRelease: async () => {}, roots: new Map() };
  docker.provider = {
    id: "fake",
    version: "0",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
    check: () => [],
    prepareImage: async () => ({ ok: true, value: "agentrun/computer:prepared" }),
    async list(labels) {
      const listed = [...held.values()].filter((one) => Object.entries(labels).every(([name, value]) => one.labels[name] === value));
      return { ok: true, value: listed.map((one) => ({ ref: one.ref, labels: one.labels, state: "running", network: "none" })) };
    },
    async create(spec) {
      const ref = { id: `c${made.length + 1}`, name: `c${made.length + 1}` };
      made.push(ref.id);
      // The sandbox's own /tmp, outside the run's folder: `cat /tmp/<name>` prints what it holds, else fails.
      const tmp = new Map();
      // A synced folder's sandbox has a folder of its own, which the runner fills and reads; a bound one's is the run's.
      const synced = spec.mount.kind === "sync";
      const root = mount || synced ? mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "replaced-box-")) : spec.mount.path;
      docker.roots.set(ref.id, root);
      const computer = fakeComputer(root, mount || synced ? { readBack: readBackOf(spec.mount, Number(spec.labels["agentrun.epoch"])) } : {});
      let argv = [];
      computer.overrides["process.start"] = (params) => ((argv = params.argv), { id: "p1", pid: 42 });
      computer.overrides["process.read"] = ({ stream, offset }) => {
        const file = /cat \/tmp\/(\S+)/.exec(argv.join(" "))?.[1];
        const text = stream === "stdout" && offset === 0 && file && tmp.has(file) ? tmp.get(file) : "";
        return { data: Buffer.from(text).toString("base64"), nextOffset: offset + Buffer.byteLength(text), dropped: 0, exited: true };
      };
      if (mount) mount.start(computer, ref.id, root);
      held.set(ref.id, { ref, labels: spec.labels, computer, tmp });
      return { ok: true, value: ref };
    },
    async connect(ref, context) {
      const client = { call: (...call) => held.get(ref.id).computer.client.call(...call), close() {} };
      const connection = { client, hello: { version: "0", os: "linux", kind: "linux", arch: "amd64", groups: ["exec", "files", "processes"] }, close: async () => {} };
      if (mount) {
        let watch;
        connection.watchMount = listen => { watch = listen; };
        connection.client = syncingClient(client, archilSync(client, context?.onSaveFailed, look => watch?.(look)));
      }
      return { ok: true, value: connection };
    },
    async attach(ref) {
      const read = await held.get(ref.id).computer.readBack();
      return { ok: true, value: { ...ref, spec: { image: "i", user: "1000:1000", network: "none", ...(read.ok ? { mount: read.value } : {}) } } };
    },
    async release(ref, how, context) {
      await docker.beforeRelease(ref);
      const blocked = mount?.release?.(ref.id, context);
      if (blocked) return blocked;
      if (mount?.blockDelete) return { ok: false, error: { code: "vendor", message: "delete failed" } };
      mount?.events.push("delete " + ref.id);
      held.delete(ref.id);
      return { ok: true, value: undefined };
    },
  };
  return docker;
}

/** `synced`: the run's folder is on a (fake) Archil disk and copied into each sandbox, in place of Docker's bind. */
async function opened(t, body = {}, { synced = false, mount } = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "runner-replaced-sandbox-"));
  // The keep's end is stamped and judged on the store's clock, so the test moves the stores' clock and the runner's together.
  const clock = { offset: 0 };
  const now = () => Date.now() + clock.offset;
  const schema = onPostgres ? await freshSchema(t) : undefined;
  /** A connection of its own to the test's one store. */
  const openStore = (role) => (schema ? openPostgresStore({ url: PG_URL, schema, role, testClock: now }) : openSqliteStore({ dataDir: dir, role, now }));
  const server = await openStore("server");
  const stores = [server];
  const runners = [];
  t.after(async () => {
    for (const runner of runners) await runner.close().catch(() => {});
    for (const store of stores.reverse()) await store.close().catch(() => {});
    if (schema) await dropSchema(schema);
    rmSync(dir, { recursive: true, force: true });
    if (synced || mount) for (const root of docker.roots.values()) rmSync(root, { recursive: true, force: true });
  });
  const provider = mount ? "e2b" : synced ? "daytona" : "docker";
  await server.agents.create({ id: "agent-1", name: "Box" }, { id: "rev-1", kind: "agentic", body: { instructions: "Work.", computer: { kind: "sandbox", provider }, ...body } });
  const launch = { input: { content: "Work." }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5.5" } };
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: launch });
  // Someone can answer an ask (server-approvers.ts APPROVERS_KEY), so a tool's ask parks.
  await server.settings.put("approvers", { approvers: true });
  await server.flush?.();
  const docker = sandboxes(mount);
  let onDisk = {};
  if (synced || mount) {
    const settings = { diskId: "dsk-0000000000000005", region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" };
    await putSealedKey(server, SEAL_KEY, `${provider.toUpperCase()}_API_KEY`, "fake-test-key");
    await saveArchilSettings(server, settings);
    await storeAgentDisk(server, "agent-1", { diskId: settings.diskId });
    await server.sealedKeys.put(ARCHIL_API_KEY_ROW, sealColumn(SEAL_KEY, sealedAt.sealedKey(ARCHIL_API_KEY_ROW), "fake-test-key"));
    const disk = Object.assign(new FakeArchilDisk(), { id: settings.diskId });
    if (mount) mount.disk(disk);
    const control = archilControlFetch();
    onDisk = { makeArchilDisk: () => disk, mountControl: { baseUrl: control.baseUrl, fetch: control.fetch } };
  }
  const computerDeps = {
    kinds: KINDS, providers: { [provider]: () => docker.provider },
    spec: () => ({ image: "agentrun/computer:test", lifetimeMs: 60_000, network: "none" }), check: { readBackOf }, now,
    ...(mount ? { now: () => mount.now, reconnect: { ...RECONNECT, pingMs: 500, stays: { answerMs: 500, pausesMs: [1], longMs: 60_000 } } } : {}),
  };
  /** A runner named `name` on its own store connection, its model `fetch`. `data`: its own data directory (another
   *  machine's), in place of the one the runners share. */
  const start = async (name, fetch, data = dir) => {
    const store = await openStore("runner");
    stores.push(store);
    const route = { model: "claude-sonnet-5.5", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => "not-a-secret" }, fetch };
    const deps = { ...onDisk, env: {}, data, journal: (claim) => store.journal(claim), store, sealKey: SEAL_KEY, routeOf: async () => route, computerForClaim: claimComputer, computerDeps };
    const onEvent = (event) => event.type === "released" && ends.push(event.end);
    const createLoop = createAdapterLoop(async (claim, run) => {
      const spec = await adapterRunSpecFromLaunch(launch, run, deps, claim);
      if (mount) mount.hands = spec.hands;
      return spec;
    });
    const runner = startRunner({ store, name, ...TIMING, onEvent, createLoop });
    runners.push(runner);
    return runner;
  };
  /** Each claim's end, as its runner said it released the run: said once the loop has closed, its computer let go. */
  const ends = [];
  // The end's commit releases the run's row (the store's rule) before the claim lets go of its sandbox, at the loop's
  // close: the run is settled when its row reads released and its runner has said so too.
  const isSettled = async (states) => {
    const now = await server.runs.get(RUN);
    return states.includes(now.state) && now.runner === null && states.includes(ends.at(-1)) && now;
  };
  const settled = (states) => until(() => isSettled(states), `the run is released ${states.join(" or ")}`);
  const summaries = async () => (await runTimeline(server, RUN, ctx)).map((row) => row.summary);
  const made = async () => {
    const row = await server.runs.get(RUN);
    const records = await journalRecords(server.journal({ runId: RUN, runner: "reader", epoch: row.epoch, until: 0, from: row.state }), ctx);
    return JSON.stringify(records).match(/agentrun\.computer\.made/g)?.length ?? 0;
  };
  /** The run's open ask, at its park. */
  const ask = async () => {
    const row = await server.runs.get(RUN);
    const records = await journalRecords(server.journal({ runId: RUN, runner: "reader", epoch: row.epoch, until: 0, from: row.state }), ctx);
    return records.entries.filter((entry) => entry.kind === "agentrun.ask").map((entry) => entry.data).at(-1);
  };
  return { server, docker, clock, start, isSettled, settled, summaries, made, ask };
}

const reminders = (body) => JSON.stringify(body).match(NOTES) ?? [];
/** Each of `bodies` holds the note once, and what stands before it, with the note, is the same in every one: it keeps its
 *  place in the conversation, so a provider's cache holds. */
const keepsItsPlace = (bodies, what, note = NOTE) => {
  assert.deepEqual(bodies.map(reminders), bodies.map(() => [note]), `${what}: in every request, once, in the sandbox's words`);
  const upTo = bodies.map(({ messages }) => {
    const at = messages.findIndex((message) => JSON.stringify(message).includes(note));
    return messages.slice(0, at + 1).map(({ role, content }) => [role, (typeof content === "string" ? [{ type: "text", text: content }] : content).map(({ cache_control: _, ...block }) => block)]);
  });
  for (const one of upTo) assert.deepEqual(one, upTo[0], `${what}: at the same place`);
};
/** The server's rows of the replaced computer, each checked labelled once. */
const serverRows = (said) => {
  assert.ok(!said.some((summary) => summary?.includes("AgentRun server note")), `no row is labelled twice: ${JSON.stringify(said)}`);
  return said.filter((summary) => summary?.startsWith("AgentRun: Your computer"));
};

test("a server's clean stop mid-request, then a restart: the resumed sandbox run's ready line says it's a new sandbox, and every request from there on holds the sandbox's note once, at its place; the first claim gets neither", { timeout: 120_000 }, async (t) => {
  const run = await opened(t, { tools: ["bash"] });
  // The first runner's first request asks for a bash, which makes its sandbox; its next is in flight until the stop cuts it.
  const before = [];
  let inFlight;
  const asked = new Promise((resolve) => (inFlight = resolve));
  const cuts = [];
  const opening = scriptedOrigin([BASH]);
  const hanging = async (url, init = {}) => {
    before.push(JSON.parse(String(init.body ?? "{}")));
    if (before.length === 1) return opening(url, init);
    inFlight();
    return await new Promise((_resolve, reject) => {
      const cut = () => reject(Object.assign(new Error("the server stopped"), { name: "AbortError" }));
      cuts.push(cut);
      init.signal?.addEventListener("abort", cut, { once: true });
    });
  };
  const first = await run.start("runner-a", hanging);
  await asked;
  assert.equal(run.docker.held.size, 1, "the first claim's sandbox is up");
  const stopping = first.close();
  for (const cut of cuts) cut();
  await stopping;
  assert.equal(run.docker.held.size, 0, "the stop deleted it: the provider lists none of the run's");

  const after = [];
  // The resume goes on at the model's second turn: a bash, which makes its sandbox, then its answer.
  await run.start("runner-b", scriptedOrigin([BASH, BASH, { say: "done" }], after));
  const row = await run.settled(["ended"]);
  assert.equal(row.state, "ended");
  assert.deepEqual(run.docker.made, ["c1", "c2"], "a fresh sandbox for the resume");
  assert.deepEqual(before.map((body) => reminders(body).length), [0, 0], "the first claim's requests carry none");
  assert.ok(after.length >= 1, "the resume sent a request");
  assert.ok(after.length >= 2, "more than one request, so a later one is seen too");
  keepsItsPlace(after, "the resumed run");
  const said = await run.summaries();
  assert.deepEqual(said.filter((summary) => summary?.startsWith("The sandbox is ready")), [READY, NEW_ONE], "the first claim's ready line, then the resume's, which says it's a new sandbox");
  assert.deepEqual(serverRows(said), [ROW], "one row of the server's, labelled once");
  assert.ok(!said.some((summary) => summary?.includes("computer.made")), "the record is never on the Timeline");
  assert.equal(await run.made(), 2, "each claim's pass recorded the sandbox it made");
});

const HOLD = "The sandbox is kept for up to 10 minutes while the run waits.";
const SAME = `${READY} It's the same sandbox, as the wait left it.`;
const LAPSED_NEW = `${READY} The time to keep the sandbox has expired. It's a new sandbox: the one before is gone, with what was on it. The run folder is kept.`;
const BASH_ASKS = { tools: ["bash", "read"], toolSettings: { bash: { permission: "ask" } } };
/** A read first, which makes the run's sandbox (at its first tool call that uses it), then the bash that asks. */
const CAT = [READ, { call: "bash", args: { command: "cat /tmp/outside-1" } }, { say: "done" }];

/** A sandbox run parked on its bash's ask, its sandbox made by a read before it, a file left in the sandbox's /tmp
 *  (outside the run's folder) before the park. */
async function parkedOnBash(t) {
  const run = await opened(t, BASH_ASKS);
  const requests = [];
  await run.start("runner-a", scriptedOrigin(CAT, requests));
  const parked = await run.settled(["parked"]);
  assert.equal(parked.state, "parked");
  const ask = await run.ask();
  assert.ok(ask, "parked on the bash's ask");
  return { run, requests, ask };
}

test("a sandbox run parked on bash's ask and approved within 10 minutes goes on on the same sandbox: no create, the file outside its folder still there, no replaced row, no note", { timeout: 120_000 }, async (t) => {
  const { run, requests, ask } = await parkedOnBash(t);
  assert.deepEqual([...run.docker.held.keys()], ["c1"], "the park kept the sandbox");
  run.docker.held.get("c1").tmp.set("outside-1", "left before the park");
  run.clock.offset = 60_000;
  // The end's commit releases the run's row, and the claim lets go of its sandbox after it, at the loop's close: the
  // sandbox held here while the row reads released, the run is not settled until its runner says it let go too.
  let letGo;
  const going = new Promise((resolve) => (letGo = resolve));
  run.docker.beforeRelease = () => going;
  await run.server.command(RUN, { kind: "approve", body: { approval: ask.callId } });
  await until(async () => {
    const row = await run.server.runs.get(RUN);
    return row.state === "ended" && row.runner === null;
  }, "the run's row reads released");
  // Let go whatever the checks say, so a failed one never leaves the runner's close waiting on the held release.
  try {
    assert.equal(run.docker.held.size, 1, "the row reads released with the sandbox still held");
    assert.equal(await run.isSettled(["ended"]), false, "not settled while the claim still holds its sandbox");
  } finally {
    letGo();
  }
  await run.settled(["ended"]);
  assert.deepEqual(run.docker.made, ["c1"], "no create at the resume");
  assert.match(JSON.stringify(requests.at(-1)), /left before the park/, "the approved bash read the file on the same sandbox");
  assert.deepEqual(requests.map(reminders).flat(), [], "no note to the model");
  const said = await run.summaries();
  assert.equal(said.filter((summary) => summary === HOLD).length, 1, `the park said it is kept: ${JSON.stringify(said)}`);
  assert.deepEqual(said.filter((summary) => summary?.startsWith("The sandbox is ready")), [READY, SAME], "the resume said it is the same one");
  assert.deepEqual(serverRows(said), [], "no replaced row");
  assert.equal(run.docker.held.size, 0, "the run's end let it go");
});

test("a sandbox run approved after 10 minutes goes on on a new sandbox: the kept one let go, said once with why, the replaced row once, and the note once in every request from there on", { timeout: 120_000 }, async (t) => {
  const { run, requests, ask } = await parkedOnBash(t);
  run.docker.held.get("c1").tmp.set("outside-1", "left before the park");
  run.clock.offset = 10 * 60_000 + 1_000;
  const first = requests.length;
  // The kept one goes at the resume, before the new one is made (releaseOlderClaims); the new one at the loop's close,
  // after the end's commit released the run's row: that one held here while the row reads released.
  let letGo;
  const going = new Promise((resolve) => (letGo = resolve));
  run.docker.beforeRelease = (ref) => (ref.id === "c2" ? going : undefined);
  await run.server.command(RUN, { kind: "approve", body: { approval: ask.callId } });
  await until(async () => {
    const row = await run.server.runs.get(RUN);
    return row.state === "ended" && row.runner === null;
  }, "the run's row reads released");
  // Let go whatever the checks say, so a failed one never leaves the runner's close waiting on the held release.
  try {
    assert.deepEqual([...run.docker.held.keys()], ["c2"], "the kept one went at the resume; the new one is still held");
    assert.equal(await run.isSettled(["ended"]), false, "not settled while the claim still holds its sandbox");
  } finally {
    letGo();
  }
  await run.settled(["ended"]);
  assert.deepEqual(run.docker.made, ["c1", "c2"], "a new sandbox");
  assert.doesNotMatch(JSON.stringify(requests.slice(first)), /left before the park/, "the file went with the kept one");
  keepsItsPlace(requests.slice(first), "after the approval, no message sent");
  const said = await run.summaries();
  assert.deepEqual(said.filter((summary) => summary?.startsWith("The sandbox is ready")), [READY, LAPSED_NEW], "said once, with why");
  assert.deepEqual(serverRows(said), [ROW], "the replaced row once");
  assert.equal(run.docker.held.size, 0, "nothing left");
});

test("an ask_person park keeps the sandbox too: the answer goes on on the same one", { timeout: 120_000 }, async (t) => {
  const run = await opened(t, { tools: ["ask_person", "read"] });
  const requests = [];
  // A read first makes the sandbox; the ask then parks the run.
  await run.start("runner-a", scriptedOrigin([READ, { call: "ask_person", args: { question: "Which region?" } }, { say: "done" }], requests));
  await run.settled(["parked"]);
  assert.equal(run.docker.held.size, 1, "kept at the park");
  await sendCommand(run.server, RUN, { kind: "steer", body: { text: "us-west-2" } });
  await run.settled(["ended"]);
  assert.deepEqual(run.docker.made, ["c1"], "the same sandbox");
  assert.deepEqual(requests.map(reminders).flat(), []);
  assert.deepEqual(serverRows(await run.summaries()), []);
});

const WRITE = { call: "write", args: { path: "notes.md", content: "written before the change" } };
const TOOLS = { tools: ["bash", "read", "write"] };
/** What the model was answered for its reads, over `requests`' last. */
const answersOf = (requests) => JSON.stringify((requests.at(-1)?.messages ?? []).flatMap(({ content }) => (Array.isArray(content) ? content : [])).filter((block) => block.type === "tool_result"));
const readyRows = (said) => said.filter((summary) => summary?.startsWith("The sandbox is ready"));
/** The steps the run's ready rows say they are. */
const readySteps = async (run) => (await runTimeline(run.server, RUN, ctx)).filter((row) => row.summary?.startsWith("The sandbox is ready")).map((row) => row.phase);

for (const [how, synced, left, folder] of [
  ["bound from this machine", false, "kept", "The run folder is kept."],
  ["synced", true, "saved", "It starts with the run folder as it was last saved."],
]) {
  test(`a turn that ended, then a message: the new sandbox, made at the turn's first call of it, holds the ${how} folder's file, and the note and the ready row say so`, { timeout: 120_000 }, async (t) => {
    const run = await opened(t, TOOLS, { synced });
    const before = [];
    const first = await run.start("runner-a", scriptedOrigin([WRITE, { say: "done" }], before));
    assert.equal((await run.settled(["ended"])).state, "ended");
    await first.close();
    assert.deepEqual(before.flatMap(reminders), [], "a run's first computer: no note");
    const after = [];
    await run.server.runs.reopen(RUN, { kind: "steer", body: { text: "Go on." } });
    await run.start("runner-b", scriptedOrigin([WRITE, { say: "done" }, READ, { say: "done" }], after));
    await until(async () => after.length >= 2 && (await run.isSettled(["ended"])), "the second turn ends");
    assert.deepEqual(run.docker.made, ["c1", "c2"], "a new sandbox for the second turn");
    keepsItsPlace(after, "the second turn", noteOf(left));
    assert.match(answersOf(after), /written before the change/, "the file is there");
    if (synced) assert.equal(readFileSync(join(run.docker.roots.get("c2"), "notes.md"), "utf8"), WRITE.args.content, "in the new sandbox itself");
    const said = await run.summaries();
    assert.deepEqual(readyRows(said), [READY, `${NEW} ${folder}`].map((line) => (synced ? line.replace("Docker", "Daytona") : line)));
    assert.deepEqual(await readySteps(run), ["computer_ready", "computer_replaced_folder_kept"]);
    assert.deepEqual(serverRows(said), [rowOf(left)]);
  });

  test(`a turn cut in the middle, then taken up by another runner: the new sandbox, made at the claim, holds the ${how} folder's file, and the note and the ready row say so`, { timeout: 120_000 }, async (t) => {
    const run = await opened(t, TOOLS, { synced });
    const { stop } = await cutAfter(run, WRITE);
    await stop();
    // A stop keeps a sandbox that isn't on the runner's own machine: this one's time passes before the next runner comes.
    if (synced) run.clock.offset = 10 * 60_000 + 1_000;
    const after = [];
    await run.start("runner-b", scriptedOrigin([WRITE, READ, { say: "done" }], after));
    assert.equal((await run.settled(["ended"])).state, "ended");
    assert.deepEqual(run.docker.made, ["c1", "c2"]);
    keepsItsPlace(after, "the resumed turn", noteOf(left));
    assert.match(answersOf(after), /written before the change/, "the file is there");
    const said = await run.summaries();
    assert.deepEqual(readyRows(said), synced ? [READY, `${NEW.replace(READY, `${READY} The time to keep the sandbox has expired.`)} ${folder}`].map((line) => line.replace("Docker", "Daytona")) : [READY, `${NEW} ${folder}`]);
    assert.deepEqual(serverRows(said), [rowOf(left)]);
  });
}

/** The run's first claim on runner-a: `call`, then a model request that hangs until `stop` ends the runner. */
async function cutAfter(run, call) {
  let inFlight, requests = 0;
  const asked = new Promise((resolve) => (inFlight = resolve));
  const cuts = [];
  const opening = scriptedOrigin([call]);
  const first = await run.start("runner-a", async (url, init = {}) => {
    if (++requests === 1) return opening(url, init);
    inFlight();
    return await new Promise((_resolve, reject) => {
      const cut = () => reject(Object.assign(new Error("the server stopped"), { name: "AbortError" }));
      cuts.push(cut);
      init.signal?.addEventListener("abort", cut, { once: true });
    });
  });
  await asked;
  return {
    stop: async () => {
      const stopping = first.close();
      for (const cut of cuts) cut();
      await stopping;
    },
  };
}

test("a run taken up by a runner on another machine, which doesn't have its folder: the note asks to check the files, and the ready row says nothing of the folder", { timeout: 120_000 }, async (t) => {
  const run = await opened(t, TOOLS);
  const { stop } = await cutAfter(run, WRITE);
  await stop();
  const elsewhere = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "replaced-elsewhere-"));
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
  const after = [];
  await run.start("runner-b", scriptedOrigin([WRITE, READ, { say: "done" }], after), elsewhere);
  assert.equal((await run.settled(["ended"])).state, "ended");
  assert.equal(existsSync(join(run.docker.roots.get("c2"), "notes.md")), false, "the file did not come with the run");
  keepsItsPlace(after, "the resumed turn", noteOf("unknown"));
  const said = await run.summaries();
  assert.deepEqual(readyRows(said), [READY, NEW]);
  assert.deepEqual(await readySteps(run), ["computer_ready", "computer_replaced"]);
  assert.deepEqual(serverRows(said), [rowOf("unknown")]);
});

// Each box starts from the last successful save. A refused save may follow a failed write
// or a successful one. Only the runner's own file API can see the disk independently.
async function mountedRun(t, steps, options = {}) {
  const requests = [];
  const mount = {
    now: Date.now(), events: [], looks: [], saved: undefined, diskReads: [], ...options,
    disk(disk) {
      const list = disk.listPage.bind(disk);
      disk.listPage = async (prefix, ...args) => {
        if (mount.failing && prefix.endsWith("/work/")) {
          mount.diskReads.push(prefix);
          if (mount.away) return new Promise(() => {});
        }
        return list(prefix, ...args);
      };
    },
    start(box, id, root) {
      mount.events.push("start " + id);
      if (mount.saved) writeFileSync(join(root, "notes.md"), mount.saved);
      mount.failing = false;
      const call = box.client.call.bind(box.client);
      let socketGoneAt;
      box.client.call = async (method, params, opts) => {
        if (method === "mount.sync") {
          // The resident server polls once a second. A sync can fail before
          // that poll, or find that the server has already closed its socket.
          if (mount.failing && mount.absent) socketGoneAt ??= mount.now + 1000;
          if (mount.failing && (mount.noServer || (socketGoneAt !== undefined && mount.now >= socketGoneAt))) {
            return { ok: false, error: { code: "not_found", message: "no Archil sync server answers" } };
          }
          const file = join(root, "notes.md");
          if (!mount.failing && existsSync(file)) mount.saved = readFileSync(file, "utf8");
          const later = join(root, "later");
          if (!mount.failing && existsSync(later)) mount.later = readFileSync(later, "utf8");
          return { ok: true, value: { exitCode: mount.failing ? 1 : 0 } };
        }
        if (method === "files.read" && params.path === "/proc/self/mounts") {
          mount.looks.push(mount.now);
          if (mount.silent) return new Promise(() => {});
          if (mount.running) mount.watched = backgroundWatched(mount.hands);
          const table = "rootfs / rootfs rw 0 0\n" + (mount.absent ? "" : "disk:/work /workspace fuse.archil rw 0 0\n");
          return { ok: true, value: { data: Buffer.from(table).toString("base64"), eof: true } };
        }
        if (mount.failing && !mount.absent && !mount.busy && (method === "files.write" || (method === "files.stat" && params.path === "/workspace"))) {
          return { ok: false, error: { code: "invalid", message: "transport endpoint is not connected" } };
        }
        if (mount.busy && method === "files.move" && params.to === "/workspace/later") mount.failing = true;
        if (method === "process.start") {
          mount.running = id;
          mount.argv = params.argv;
          return { ok: true, value: { id: "1", pid: 42 } };
        }
        if (mount.running === id && method === "process.list") return { ok: true, value: { processes: [{ id: "1", pid: 42, argv: mount.argv, running: true, startedAt: mount.now }], truncated: false, next: 0 } };
        return call(method, params, opts);
      };
    },
  };
  const run = await opened(t, { tools: [...TOOLS.tools, "bash_background", "ask_person"] }, { mount });
  const script = steps.map(step => step.fail ? { call: "write", args: { path: "later", content: "later" } } : step);
  const origin = scriptedOrigin(script, requests);
  const runner = await run.start("runner-a", (...args) => {
    const step = steps[requests.length];
    if (step?.say) mount.atAnswer = mount.events.at(-1);
    if (step && !step.say) {
      mount.now += step.after ?? 15000;
      if (!mount.busy || !step.fail) mount.failing = !!step.fail;
    }
    return origin(...args);
  });
  if (options.park) {
    await run.settled(["parked"]);
    await sendCommand(run.server, RUN, { kind: "steer", body: { text: "Carry on." } });
  }
  const row = await run.settled(["ended", "failed"]);
  const view = await viewOverStore(run.server, RUN, { origin: "https://run.test", serverSecrets: () => [] });
  return { ...run, row, view, mount, requests, runner, script };
}

const FAIL = { fail: true };
const DONE = { say: "done" };
const missingFiles = /since .*last saved may be missing/;

for (const [condition, options] of [
  ["unmounted", { absent: true }],
  ["unmounted before the first save fails", { absent: true, noServer: true }],
  ["disconnected", {}],
]) test(`a live sandbox loses its folder (${condition}), then another takes the next call`, async t => {
  const run = await mountedRun(t, [WRITE, FAIL, { ...FAIL, after: 14999 }, { ...FAIL, after: 1 }, READ, DONE], options);
  assert.deepEqual(run.mount.events, ["start c1", "delete c1", "start c2", "delete c2"]);
  assert.equal(run.mount.looks.length, 2);
  assert.equal(run.mount.looks[1] - run.mount.looks[0], 15000);
  assert.equal(run.mount.diskReads.length, 1);
  assert.match(answersOf(run.requests), missingFiles);
  assert.match(answersOf(run.requests), /written before the change/);
  const timeline = await run.summaries();
  assert.ok(timeline.some(row => row?.includes("Its computer was lost") && row.includes("c2")));
  assert.ok(timeline.some(row => missingFiles.test(row)));
  assert.equal(run.view.folder_sync_failed.reason, "computer_gone");
  assert.equal(run.mount.atAnswer, "start c2");
  assert.match(run.view.folder_sync_failed.message, missingFiles);
  assert.equal(run.row.state, "ended");
  await run.runner.close();
  await run.server.runs.reopen(RUN, { kind: "steer", body: { text: "Go on." } });
  const after = [];
  await run.start("runner-b", scriptedOrigin([...run.script, READ, DONE], after));
  await until(async () => after.length >= 2 && await run.isSettled(["ended"]), "the next message finishes");
  assert.match(answersOf(after), /written before the change/);
});

for (const count of [1, 5]) test(`a readable mount keeps its files for a later save after ${count} refused writes`, async t => {
  const run = await mountedRun(t, [WRITE, ...Array(count).fill(FAIL), READ, DONE], { busy: true });
  assert.equal(run.mount.looks.length, count);
  assert.deepEqual(run.docker.made, ["c1"]);
  assert.equal(run.view.folder_sync_failed, undefined);
  assert.equal(run.mount.later, "later", "a later successful sync saved the file");
  assert.equal(run.mount.diskReads.length, 0);
});

test("a missing sync server alone never replaces a readable mount", async t => {
  const run = await mountedRun(t, [WRITE, FAIL, FAIL, READ, DONE], { busy: true, noServer: true });
  assert.equal(run.mount.looks.length, 2);
  assert.deepEqual(run.mount.diskReads, []);
  assert.deepEqual(run.docker.made, ["c1"]);
  assert.equal(run.view.folder_sync_failed, undefined);
  assert.equal(run.mount.later, "later");
});

for (const condition of ["silent", "away", "gone"]) test(`a refused last save with no further tool call (${condition})`, async t => {
  const run = await mountedRun(t, [WRITE, FAIL, FAIL, ...(condition === "gone" ? [] : [FAIL]), DONE], { [condition]: true });
  assert.deepEqual(run.docker.made, ["c1"]);
  assert.equal(run.mount.looks.length, condition === "gone" ? 2 : 3);
  assert.equal(run.mount.diskReads.length, condition === "silent" ? 0 : condition === "away" ? 2 : 1);
  assert.equal(run.row.state, "ended");
  assert.equal(run.view.result.final_answer, "done");
  assert.match(run.view.folder_sync_failed.message, condition === "gone" ? missingFiles : /final sync failed/);
});

test("a successful save between disconnected reads clears the first observation", async t => {
  const run = await mountedRun(t, [WRITE, FAIL, WRITE, FAIL, READ, DONE]);
  assert.equal(run.mount.looks.length, 2);
  assert.deepEqual(run.mount.diskReads, []);
  assert.deepEqual(run.docker.made, ["c1"]);
  assert.equal(run.view.folder_sync_failed, undefined);
});

test("a failed delete never puts two computers on the mounted folder", async t => {
  const run = await mountedRun(t, [WRITE, FAIL, FAIL, READ, DONE], { blockDelete: true });
  assert.deepEqual(run.docker.made, ["c1"]);
  assert.match(answersOf(run.requests), /has not ended yet/);
});

test("repeated mount loss spends the same two replacements", async t => {
  const run = await mountedRun(t, [WRITE, FAIL, FAIL, READ, FAIL, FAIL, READ, FAIL, FAIL, DONE]);
  assert.deepEqual(run.docker.made, ["c1", "c2", "c3"]);
  assert.equal(run.view.error.code, "computer_unavailable");
  assert.match(run.view.error.message, /sandbox was lost 3 times.*at most 2/);
});

test("the background command ends with the sandbox whose mount disappeared", { timeout: 20000 }, async t => {
  const run = await mountedRun(t, [{ call: "bash_background", args: { command: "sleep 60" } }, FAIL, FAIL, DONE]);
  assert.equal(run.mount.watched, true);
  assert.match(JSON.stringify(run.requests.flatMap(request => request.messages)), /Background process 1 ended: its computer was lost\./);
  assert.equal(backgroundWatched(run.mount.hands, Date.now() + 30_000), false);
  assert.equal(run.row.state, "ended");
});

test("a sandbox given up for a lost mount never holds the next call or message for a save", { timeout: 60_000 }, async t => {
  for (const next of ["tool", "message at a park", "message after the turn"]) {
    const park = next === "message at a park";
    const after = next === "message after the turn";
    const releases = [];
    const steps = [WRITE, FAIL, FAIL, ...(park ? [{ call: "ask_person", args: { question: "Continue?" } }] : []), ...(after ? [] : [READ]), DONE];
    // The release reports a missed save before the end hook for a replacement,
    // after it for a park or end. A failed delete must carry the decision to
    // the next claim, which still has to confirm deletion before starting c2.
    const run = await mountedRun(t, steps, {
      park,
      release(id, context) {
        if (id !== "c1") {
          assert.equal(context.mountLost, undefined);
          context.onSaved();
          return;
        }
        releases.push(context.mountLost);
        if (!context.mountLost) {
          context.onUnsaved({ code: "refused", left: true });
          return { ok: false, error: { code: "refused", left: true, message: "still waiting for a save" } };
        }
        context.onUnsaved({ code: "gone", left: false });
        if (next !== "tool" && releases.length === 1) return { ok: false, error: { code: "vendor", message: "delete failed" } };
      },
    });
    assert.equal(run.row.state, "ended", next);
    assert.equal(run.view.result.final_answer, "done", next);
    if (after) {
      await run.runner.close();
      await run.server.runs.reopen(RUN, { kind: "steer", body: { text: "Once more." } });
      await run.start("runner-b", scriptedOrigin([...run.script, READ, DONE], run.requests));
      await until(async () => run.requests.length > steps.length && await run.isSettled(["ended"]), next);
    }
    await until(() => run.mount.events.includes("delete c2"), `${next}: the replacement is deleted`);
    assert.deepEqual(releases, next === "tool" ? [true] : [true, true], next);
    assert.deepEqual(run.mount.events, ["start c1", "delete c1", "start c2", "delete c2"], next);
    assert.match(answersOf(run.requests), /written before the change/, next);
    const { server } = run;
    assert.equal(await server.settings.get("older_computer_wait:" + RUN), undefined, next);
    const notes = async () => (await journalEntries(server.readJournal(RUN), ctx)).filter(e => e.kind.startsWith("agentrun.folder_sync_"));
    assert.deepEqual(await server.settings.all({ prefix: "standing_computer:" + RUN + ":" }), [], next);
    const losses = (await notes()).filter(e => e.data.computer === "c1");
    assert.equal(losses.at(-1)?.data.code, "mount_lost", next);
    if (next === "tool") assert.equal(losses[0].data.code, "gone", "the release reported its own loss first");
    const warning = async () => {
      const view = await viewOverStore(server, RUN, { origin: "https://run.test", serverSecrets: () => [] });
      assert.equal(view.folder_sync_failed?.reason, "computer_gone", next);
      assert.match(view.folder_sync_failed.message, missingFiles, next);
      assert.equal(view.folder_sync_failed.at, new Date(losses.at(-1).data.at).toISOString(), next);
      assert.ok((await notes()).some(e => e.data.computer === "c1" && e.data.words === view.folder_sync_failed.message), next);
    };
    await warning();
    // The replacement's own release can report a failure, then save on a retry.
    const claim = { runId: RUN, epoch: (await server.runs.get(RUN)).epoch - 1 };
    const saved = { computer: "c2", at: Date.now(), words: "Saved." };
    assert.equal(await server.runs.releaseNote(claim, { ...saved, words: "Save failed.", code: "refused", provider: "e2b", timed_out: false, deadline_ms: 0 }, false), true);
    assert.equal((await notes()).at(-1).data.computer, "c2");
    if (park || after) {
      const view = await viewOverStore(server, RUN, { origin: "https://run.test", serverSecrets: () => [] });
      assert.deepEqual(view.folder_sync_failed, { reason: "failed", message: "Save failed.", at: new Date(saved.at).toISOString() });
      assert.deepEqual((await notes()).filter(e => e.data.computer === "c1"), losses, "the earlier loss still stands");
    } else await warning();
    assert.equal(await server.runs.releaseNote(claim, saved, false), true);
    assert.equal((await notes()).at(-1).kind, "agentrun.folder_sync_landed");
    await warning();
    t.diagnostic(next + " continued on c2 after confirmed deletion of c1. The warning still names c1.");
  }
});
