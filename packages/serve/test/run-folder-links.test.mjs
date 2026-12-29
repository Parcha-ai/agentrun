// A run's folder is never made through a symbolic link: at the claim, every folder between the data folder and the run's
// is looked at without following it, and a link there ends the run for good, nothing made and no mode changed where it
// points. The data folder itself may be a link. The agent's own folder is learn-seed.test.mjs's row, its workspace folder
// pane-loop.test.mjs's.
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fakeAnthropic } from "@parcha/agentrun-harness-claude/testing";
import { agent, FAUX, follow, scratch, serve, startInProcessRunner } from "./support.mjs";

const { agentFolder, runFolder, scratchFolder } = await import("../dist/workspace/paths.js");
const { openRunWorkspace } = await import("../dist/workspace/run-workspace.js");

const WORDS = (below) => `${below} is a symbolic link, and a run's folder is never made through one`;
const AGENT = "linked";

/** Every entry under `dir`, and `dir` itself, with its mode and a file's content. */
function held(dir, at = "") {
  const path = join(dir, at);
  const stat = lstatSync(path);
  const own = [at, stat.mode & 0o7777, stat.isFile() ? readFileSync(path, "utf8") : null];
  return stat.isDirectory() ? [own, ...readdirSync(path).sort().flatMap((name) => held(dir, join(at, name)))] : [own];
}

/** A folder a link points to, with a mode and a file of its own. */
function marked(dir) {
  writeFileSync(join(dir, "kept"), "kept\n", { mode: 0o440 });
  chmodSync(dir, 0o751);
  return dir;
}

/** A link at `at` to a folder of its own, marked. */
async function linked(t, at) {
  const target = marked(await scratch(t));
  mkdirSync(dirname(at), { recursive: true });
  symlinkSync(target, at);
  return { target, before: held(target) };
}

/** The image's helper for runs with users of their own, stood in for: every call logged, `own runner` reopens what it is
 *  given, `run` becomes the run's process, the rest succeed. */
async function slots(t) {
  const dir = await scratch(t);
  const helper = join(dir, "agentrun-runas");
  writeFileSync(helper, `#!/bin/sh\necho "$*" >> "$(dirname "$0")/log"\ncase "$1" in\nown) [ "$2" = runner ] && { shift 2; chmod -R u+rwx "$@" 2>/dev/null; }; exit 0 ;;\nrun) shift 2; while [ "$1" != -- ]; do shift; done; shift; exec "$@" ;;\nesac\nexit 0\n`);
  chmodSync(helper, 0o755);
  const log = join(dir, "log");
  return {
    childRuns: { isolation: { kind: "uid", helper, first: 0, slots: 1 }, log: () => {} },
    asked: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []),
  };
}

/** How a run's folders are made: in its runner, or for a process of its own (one user for all, or a slot's own). */
const RUNNERS = {
  "in its runner": async () => ({}),
  "in a process of its own": async () => ({ childRuns: { log: () => {} } }),
  "as a slot's own user": slots,
};

async function start(api) {
  const run = await api("POST", `/agents/${AGENT}/runs`, { input: { content: "Hello." }, max_cost_usd: 1 });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  return run.body.run_id;
}

/** Waits for `done` to hold; `what` says what did not, after a minute. */
async function until(done, what) {
  for (const end = Date.now() + 60_000; !done(); await new Promise((resolve) => setTimeout(resolve, 20))) assert.ok(Date.now() < end, what());
}

/** The runs a runner has let go of: its claim's cleanup over. */
function releases() {
  const released = new Set();
  return { released, onEvent: (event) => void (event.type === "released" && released.add(event.runId)) };
}

/** The run ended for good at the link `below` the data folder: claimed `claims` times in all, nothing held under its cap,
 *  and the folder the link points to as it was. */
async function refused({ api, store }, runId, below, { target, before }, claims = 1) {
  await follow(api, runId, ["completed", "failed"], { deadlineMs: 60_000 });
  const { body: run } = await api("GET", `/runs/${runId}`);
  assert.equal(run.status, "failed", JSON.stringify(run));
  assert.equal(run.error.message, WORDS(below));
  const { body: timeline } = await api("GET", `/runs/${runId}/timeline`);
  assert.ok(!JSON.stringify([run, timeline]).includes(target), "the words name the link, not where it points");
  assert.deepEqual(held(target), before, "where the link points holds what it held, its modes unchanged");
  assert.equal((await store.runAttempts.forRun(runId)).length, claims, "claimed once");
  assert.ok(!(await store.claim(runId, "runner-after")), "final: no claim takes it again");
  const { body: usage } = await api("GET", `/runs/${runId}/usage`);
  // A usage line holds what the run's cap holds for a call: none of a run that ran no step, and no line a resumed one adds.
  assert.doesNotMatch(JSON.stringify([run.cost, usage]), /held_usd/, "nothing stays held under its cap");
  if (claims === 1) assert.deepEqual([run.cost.usd ?? 0, usage.total.usd, usage.lines], [0, 0, []], "nothing spent");
}

test("every folder from the data folder down to the run's is looked at: a link at disk, agents or the agent's folder is refused, nothing made where it points", async (t) => {
  for (const below of ["disk", "disk/agents", relative("/d", agentFolder("/d", AGENT))]) {
    const data = await scratch(t);
    const link = await linked(t, join(data, below));
    await assert.rejects(openRunWorkspace({ mode: 1, agentId: AGENT, runId: "run-1", data, log: () => {} }), { message: WORDS(below) });
    assert.deepEqual(held(link.target), link.before, below);
  }
});

for (const [how, options] of Object.entries(RUNNERS)) {
  test(`${how}: an agent's runs folder that is a link ends the run at its claim`, { timeout: 120_000 }, async (t) => {
    const server = await serve(t, await options(t));
    assert.equal((await server.api("POST", "/agents", agent(AGENT))).status, 201);
    const runs = join(agentFolder(server.data, AGENT), "runs");
    const link = await linked(t, runs);
    await refused(server, await start(server.api), relative(server.data, runs), link);
  });
}

for (const how of ["in a process of its own", "as a slot's own user"]) {
  test(`${how}: a scratch parent that is a link ends the run at its claim`, { timeout: 120_000 }, async (t) => {
    const runner = await RUNNERS[how](t);
    const server = await serve(t, runner);
    assert.equal((await server.api("POST", "/agents", agent(AGENT))).status, 201);
    const parent = dirname(scratchFolder(server.data, AGENT, "run-1"));
    const link = await linked(t, parent);
    await refused(server, await start(server.api), relative(server.data, parent), link);
    assert.deepEqual((runner.asked?.() ?? []).filter((call) => /^(own|run) /.test(call)), [], "no slot was given a folder");
  });
}

for (const [how, options] of Object.entries(RUNNERS)) {
  test(`${how}: a resumed run whose parent became a link in between ends at that claim, no mode changed`, { timeout: 120_000 }, async (t) => {
    const { released, onEvent } = releases();
    const server = await serve(t, { ...(await options(t)), onEvent });
    assert.equal((await server.api("POST", "/agents", agent(AGENT))).status, 201);
    const runId = await start(server.api);
    await follow(server.api, runId, ["completed"], { deadlineMs: 60_000 });
    // Its first claim's cleanup still works in its folders after the run completes: over before anything is moved.
    await until(() => released.has(runId), () => "the first claim was never let go");
    const claims = (await server.store.runAttempts.forRun(runId)).length;
    // The run's parent moved aside, a link in its place: the run's own folder is still where the link points.
    const runs = dirname(dirname(runFolder(server.data, AGENT, runId)));
    const target = join(await scratch(t), "moved");
    renameSync(runs, target);
    marked(target);
    symlinkSync(target, runs);
    const before = held(target);
    const sent = await server.api("POST", `/runs/${runId}/messages`, { content: "And again." });
    assert.ok(sent.status < 300, JSON.stringify(sent.body));
    await refused(server, runId, relative(server.data, runs), { target, before }, claims + 1);
  });

  test(`${how}: a data folder that is itself a link runs as before`, { timeout: 120_000 }, async (t) => {
    const dir = await scratch(t);
    mkdirSync(join(dir, "real"));
    symlinkSync(join(dir, "real"), join(dir, "data"));
    const server = await serve(t, { data: join(dir, "data"), faux: FAUX, runner: false });
    assert.equal((await server.api("POST", "/agents", agent(AGENT))).status, 201);
    const runId = await start(server.api);
    const close = await startInProcessRunner(server.data, { faux: FAUX, mcpOwn: server.own, ...(await options(t)) });
    try {
      await follow(server.api, runId, ["completed", "failed"], { deadlineMs: 60_000 });
      const { body: run } = await server.api("GET", `/runs/${runId}`);
      assert.equal(run.status, "completed", JSON.stringify(run));
      assert.ok(existsSync(runFolder(join(dir, "real"), AGENT, runId)), "the run's folder, under the folder the data link names");
    } finally {
      await close();
    }
  });
}

/** A run that works, in a slot of its own, until the test says so: one slot, and what its runner logs and lets go. */
async function working(t) {
  const dir = await scratch(t);
  const gate = join(dir, "gate");
  const faux = join(dir, "faux-work.mjs");
  writeFileSync(faux, `import { existsSync, writeFileSync } from "node:fs";
export default async function reply(context, faux) {
  writeFileSync(${JSON.stringify(`${gate}.asked`)}, "");
  while (existsSync(${JSON.stringify(dir)}) && !existsSync(${JSON.stringify(gate)})) await new Promise((resolve) => setTimeout(resolve, 20));
  return faux.message("Done.");
}
`);
  const helper = await slots(t);
  const lines = [];
  const { released, onEvent } = releases();
  const server = await serve(t, { faux, onEvent, childRuns: { ...helper.childRuns, log: (line) => void lines.push(line) } });
  for (const id of [AGENT, "next"]) assert.equal((await server.api("POST", "/agents", agent(id))).status, 201);
  const said = (what) => () => `${what}: ${lines.join("\n")}; ${helper.asked().join(" | ")}`;
  const runId = await start(server.api);
  await until(() => existsSync(`${gate}.asked`), said("the run never asked its model"));
  const before = helper.asked().length;
  return {
    server,
    runId,
    lines,
    /** Lets the run end; what its runner asked of the helper from then until it let the claim go. */
    async end() {
      writeFileSync(gate, "");
      await until(() => released.has(runId), said("the run was never let go"));
      return helper.asked().slice(before);
    },
    /** The next run is not given the slot: handed back unstarted, the helper asked to run one run in all. */
    async notGivenToTheNext() {
      const sent = await server.api("POST", "/agents/next/runs", { input: { content: "Hello." }, max_cost_usd: 1 });
      assert.equal(sent.status, 202, JSON.stringify(sent.body));
      const runs = () => helper.asked().filter((call) => call.startsWith("run 0 ")).length;
      await until(() => runs() > 1 || lines.some((line) => line.startsWith(`run ${sent.body.run_id}: handed back unstarted`)), said("the next run was neither run nor handed back"));
      assert.equal(runs(), 1, `the slot is not given to the next run: ${helper.asked().join(" | ")}`);
      assert.ok(lines.includes(`run ${runId}: slot 0 is retired: the runner could not confirm cleanup and will not reuse it until restart`), lines.join("\n"));
    },
  };
}

/** The folders the helper was asked to give back to the server among `calls`. */
const takenBack = (calls) => calls.filter((call) => call.startsWith("own runner ")).map((call) => call.slice("own runner ".length));

for (const [what, both] of [["the run's folder", false], ["the run's folder and its scratch folder", true]]) {
  test(`as a slot's own user: a link that comes above ${what} while the run works leaves what it points to, and the slot is not given to the next run`, { timeout: 120_000 }, async (t) => {
    const { server, runId, end, notGivenToTheNext } = await working(t);
    const scratchTop = scratchFolder(server.data, AGENT, runId);
    const parents = [join(agentFolder(server.data, AGENT), "runs"), ...(both ? [dirname(scratchTop)] : [])];
    const links = [];
    for (const parent of parents) {
      renameSync(parent, join(await scratch(t), "moved"));
      links.push(await linked(t, parent));
    }
    const calls = await end();
    for (const { target, before } of links) assert.deepEqual(held(target), before, "where the link points holds what it held, its modes unchanged");
    assert.deepEqual(takenBack(calls), both ? [] : [scratchTop], "only a folder with no link above it is taken back");
    await notGivenToTheNext();
  });
}

test("as a slot's own user: a look for a link that fails at the run's end leaves the folder, its scratch not swept and the slot not given to the next run", { timeout: 120_000 }, async (t) => {
  const { server, runId, end, notGivenToTheNext } = await working(t);
  const scratchTop = scratchFolder(server.data, AGENT, runId);
  // A file where the runs folder was: the look at the run's folder under it fails (ENOTDIR), for any user.
  const runs = join(agentFolder(server.data, AGENT), "runs");
  renameSync(runs, join(await scratch(t), "moved"));
  writeFileSync(runs, "not a folder\n", { mode: 0o440 });
  const before = held(runs);
  const calls = await end();
  assert.deepEqual(takenBack(calls), [scratchTop], "the folder the look failed at is not taken back");
  assert.deepEqual(held(runs), before, "left as it was");
  assert.ok(existsSync(scratchTop), "the run's scratch is not swept");
  await notGivenToTheNext();
});

test("as a slot's own user: a run that ends as usual gives its slot back to the next run", { timeout: 120_000 }, async (t) => {
  const helper = await slots(t);
  const lines = [];
  const server = await serve(t, { childRuns: { ...helper.childRuns, log: (line) => void lines.push(line) } });
  assert.equal((await server.api("POST", "/agents", agent(AGENT))).status, 201);
  for (let n = 0; n < 2; n++) await follow(server.api, await start(server.api), ["completed"], { deadlineMs: 60_000 });
  assert.equal(helper.asked().filter((call) => call.startsWith("run 0 ")).length, 2, helper.asked().join(" | "));
  assert.deepEqual(lines.filter((line) => line.includes("is retired")), []);
});

/** A server with no runner yet, for a run that stays in its runner: on Pi, or on Claude Code's CLI (the pinned one,
 *  against a fake model endpoint on loopback). `ran` runs `body` with a runner beside the server. */
async function inRunner(t, kind) {
  let options = { faux: FAUX };
  let definition = agent(AGENT);
  if (kind === "a CLI run") {
    const fake = await fakeAnthropic({ reply: () => ({ text: "Claude answered." }) });
    const saved = { ...process.env };
    t.after(async () => {
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
      await fake.close();
    });
    delete process.env.AGENT_MODEL_BASE_URL;
    Object.assign(process.env, { ANTHROPIC_API_KEY: `not-a-secret-${"anthropic"}`, ANTHROPIC_BASE_URL: fake.url, AGENT_MODEL: "anthropic/claude-sonnet-5-5" });
    options = { faux: undefined };
    definition = agent(AGENT, { harness: "claude-agent", model: "anthropic/claude-sonnet-5-5" });
  }
  const server = await serve(t, { ...options, runner: false });
  assert.equal((await server.api("POST", "/agents", definition)).status, 201);
  const { released, onEvent } = releases();
  return {
    server,
    released,
    async ran(body) {
      const close = await startInProcessRunner(server.data, { ...options, mcpOwn: server.own, onEvent });
      try {
        await body();
      } finally {
        await close();
      }
    },
  };
}

/** A run's scratch folders a link may be at, and a file behind it where the run's sweeps would reach. */
const SCRATCH = {
  "the agent's scratch folder": (data, runId) => [dirname(scratchFolder(data, AGENT, runId)), join(runId, "harness", "0", "kept")],
  "the run's scratch folder": (data, runId) => [scratchFolder(data, AGENT, runId), join("harness", "0", "kept")],
};

for (const kind of ["a Pi run", "a CLI run"]) {
  for (const [what, place] of Object.entries(SCRATCH)) {
    test(`in its runner: ${kind} with a link at ${what} is refused at its start, what is behind the link unchanged after its end too`, { timeout: 120_000 }, async (t) => {
      const { server, released, ran } = await inRunner(t, kind);
      const runId = await start(server.api);
      const [at, file] = place(server.data, runId);
      const { target } = await linked(t, at);
      mkdirSync(dirname(join(target, file)), { recursive: true });
      writeFileSync(join(target, file), "kept\n");
      const before = held(target);
      await ran(async () => {
        await refused(server, runId, relative(server.data, at), { target, before });
        await until(() => released.has(runId), () => "the run was never let go");
      });
      assert.deepEqual(held(target), before, "unchanged once the run has ended and its runner has closed");
    });
  }

  test(`in its runner: ${kind} with no link runs as before, its scratch folder swept at its end`, { timeout: 120_000 }, async (t) => {
    const { server, released, ran } = await inRunner(t, kind);
    const runId = await start(server.api);
    await ran(async () => {
      await follow(server.api, runId, ["completed", "failed"], { deadlineMs: 60_000 });
      const { body: run } = await server.api("GET", `/runs/${runId}`);
      assert.equal(run.status, "completed", JSON.stringify(run));
      await until(() => released.has(runId), () => "the run was never let go");
      assert.equal(existsSync(scratchFolder(server.data, AGENT, runId)), false, "swept at the run's end");
    });
  });
}
