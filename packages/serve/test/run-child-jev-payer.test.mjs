// Whether the server pays for a run's Jev decides whether the run's cap leaves them out (absorbed.ts serverPaysJev). A
// run's own process is started without the route and without a key, so its runner tells it. Each row starts the real
// program of a run's process (runner/run-child.js) through childLoops and reads the answer inside that process.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { storeOn } from "./store-helpers.mjs";

const { childLoops } = await import("../dist/runner/run-child-host.js");
const { claimAbsorbed, platformAbsorbed } = await import("../dist/absorbed.js");
const { launchBody } = await import("../dist/run-launch.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { GATEWAY_SETTING, withSavedGateway } = await import("../dist/model-gateway.js");
const { RUN_SECRETS } = await import("../dist/run-secrets.js");

const MARK = "AGENTRUN_JEV_SERVER_PAYS";
const SEAL_KEY = Buffer.alloc(32, 7);
const at = (path) => new URL(path, import.meta.url);
const GATEWAY = "https://gateway.example.com";
const BASE = { PATH: process.env.PATH, HOME: "/tmp", AGENTRUN_ABSORBED_PROVIDERS: "jev,typesafe" };
const SERVER = ["jev", "typesafe"];
/** How long from a row's start it waits for its run's processes to end: under the row's own 60 s, so one that does not
 *  end fails the row with what it waited for and what was said meanwhile, not with the time alone. */
const ENDED_BY_MS = 55_000;
/** How long a process that has said its answer is given to exit by itself. */
const EXIT_MS = 5_000;

/** What each thread of the processes from `root` down is at, as Linux tells it: a process that does not end says so here,
 *  waiting on a lock (futex), on its events (epoll) or on a child. "" where there is no /proc. */
function threadsOf(root) {
  const read = (path) => { try { return readFileSync(path, "utf8").trim(); } catch (error) { return error.code; } };
  const list = (path) => { try { return readdirSync(path); } catch { return []; } };
  return list(`/proc/${root}/task`).flatMap((id) => {
    const at = `/proc/${root}/task/${id}`;
    const children = read(`${at}/children`).split(" ").filter((pid) => /^\d+$/.test(pid));
    return [`${root}/${id} ${read(`${at}/comm`)}: ${/^State:\s+(.*)$/m.exec(read(`${at}/status`))?.[1]}, in ${read(`${at}/wchan`)}, syscall ${read(`${at}/syscall`)}`, ...children.map(threadsOf)];
  }).join("\n");
}

/** Whether `work` settles, either way, before the time `by` (ms). */
async function settlesBy(work, by) {
  let timer;
  const late = new Promise((resolve) => (timer = setTimeout(resolve, by - Date.now(), false)));
  const settled = await Promise.race([work.then(() => true, () => true), late]);
  clearTimeout(timer);
  return settled;
}

/** What the process of a run started by a runner of `env` says as it ends: what its cap absorbs, and whether the mark is
 *  still on the environment its commands would inherit. */
async function inRun(t, env, { saved, planted, resumedWith } = {}) {
  const by = Date.now() + ENDED_BY_MS;
  const { store, dir: data } = await storeOn(t);
  if (saved) await store.settings.put(GATEWAY_SETTING, { v: 1, base_url: saved, ids: "as_named", models: {} });
  await store.agents.create({ id: "agent", name: "Plain" }, { id: "rev", kind: "agentic", body: { instructions: "Answer.", ...planted } });
  const body = launchBody({ input: { content: "Answer." }, title: "Answer", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5-5" } });
  await store.runs.create({ id: "run", agentId: "agent", revisionId: "rev" }, { body: { ...body, ...planted } });
  const out = join(data, "said.json");
  const probe = join(data, "probe.mjs");
  writeFileSync(probe, `import { writeFileSync } from "node:fs";
import { claimAbsorbed, platformAbsorbed } from ${JSON.stringify(at("../dist/absorbed.js").href)};
process.stderr.write("the run's process started\\n");
process.on("exit", () => writeFileSync(${JSON.stringify(out)}, JSON.stringify({ absorbed: [...claimAbsorbed(process.env, undefined)].sort(), pane: [...platformAbsorbed(process.env, new Set())].sort(), mark: process.env.${MARK} ?? null })));
`);
  // The run's process ends itself once its body has run: this test needs no turn of it.
  const end = join(data, "end.mjs");
  writeFileSync(end, `await import(${JSON.stringify(at("../dist/runner/run-child.js").href)}); process.stderr.write("the run's program is loaded\\n"); process.exit(0);\n`);
  const argv = [process.execPath, "--import", probe, "--import", fileURLToPath(at("../dist/secrets.js")), end];
  const start = async (runnerEnv) => {
    const deps = { store, data, sealKey: SEAL_KEY, env: { ...BASE, ...runnerEnv }, computerForClaim: async () => { throw new Error("no computer here"); } };
    const said = [];
    const loop = childLoops({ deps, isolation: { kind: "process", why: "a test's runner" }, log: (line) => void said.push(line), argv })({
      signal: new AbortController().signal, journal: (claim) => store.journal(claim), flush: async () => {}, delivered: Promise.resolve(), redact: heldRedactor((text) => text),
    });
    const claim = await store.claim("run", "fixture", { leaseMs: 60_000 });
    const started = loop.start(claim);
    // What the process says it writes as it exits, whole or not yet. Node's own exit can wait for a thread of its own
    // that never ends: that process is ended here, once it has said its answer.
    const answer = () => { try { return JSON.parse(readFileSync(out, "utf8")); } catch { return undefined; } };
    let ended = false;
    while (!ended && Date.now() < by && answer() === undefined) ended = await settlesBy(started, Math.min(by, Date.now() + 100));
    const killed = !ended && answer() !== undefined && !(await settlesBy(started, Math.min(by, Date.now() + EXIT_MS)));
    if (killed) loop.killNow();
    if (!(await settlesBy(started, by))) {
      const state = loop.processRoot() === undefined ? "no process of the run was running" : `the run's process was still running, its threads:\n${threadsOf(loop.processRoot())}\n`;
      loop.killNow();
      assert.fail(`waited ${ENDED_BY_MS / 1000} s from the row's start for the run's process to end and its claim to settle: ${state}. Its runner had said:\n${said.join("\n")}`);
    }
    // A process that ended itself fails its run; one ended here is a death, which hands the run back.
    await (killed ? started.catch(() => undefined) : assert.rejects(started));
    await store.release(claim, { cut: "drain" });
    const answered = answer();
    rmSync(out, { force: true });
    assert.ok(answered, `the run's process ended without its answer. Its runner had said:\n${said.join("\n")}`);
    return answered;
  };
  const first = await start(env);
  return resumedWith ? [first, await start(resumedWith)] : first;
}

for (const [who, env, absorbed, more] of [
  ["the operator's route: the server", { AGENTRUN_JEV_ROUTE: "operator_gateway", AGENTRUN_JEV_OPERATOR_KEY: "not-a-secret-operator", AGENT_MODEL_BASE_URL: GATEWAY }, SERVER],
  ["the server's TypeSafe key: not known", { TYPESAFE_API_KEY: "fake-test-key" }, []],
  ["the server's OpenRouter key beside a gateway: not known", { OPENROUTER_API_KEY: "fake-test-key", AGENT_MODEL_BASE_URL: GATEWAY }, []],
  ["the run's own key: the run", { AGENTRUN_JEV_ROUTE: "run_gateway", AGENT_MODEL_BASE_URL: GATEWAY }, []],
  ["no route said: not known", {}, []],
  ["a gateway saved in Settings: the run", {}, [], { saved: GATEWAY }],
  ["a gateway saved in Settings on an operator_gateway server: the run", { AGENTRUN_JEV_ROUTE: "operator_gateway", AGENTRUN_JEV_OPERATOR_KEY: "not-a-secret-operator" }, [], { saved: GATEWAY }],
  ["the operator's route, a no planted in the runner's environment: the server", { AGENTRUN_JEV_ROUTE: "operator_gateway", AGENTRUN_JEV_OPERATOR_KEY: "not-a-secret-operator", AGENT_MODEL_BASE_URL: GATEWAY, [MARK]: "0" }, SERVER, { planted: { env: { [MARK]: "0" }, [MARK]: "0" } }],
  ["the mark planted in the runner's environment, the agent and the request: ignored", { AGENT_MODEL_BASE_URL: GATEWAY, [MARK]: "1" }, [], { planted: { env: { [MARK]: "1" }, [MARK]: "1" } }],
]) test(`who pays for a run's Jev, in its own process and on its server. ${who}`, { timeout: 60_000 }, async (t) => {
  assert.deepEqual(await inRun(t, env, more), { absorbed, pane: absorbed, mark: null }, "in the run's own process, the mark off its environment");
  const server = { ...BASE, ...env };
  assert.deepEqual([...claimAbsorbed(server, undefined)].sort(), absorbed, "a runner with no isolation, whose loop reads its own environment");
  assert.deepEqual([...platformAbsorbed(server, new Set())].sort(), absorbed, "the server's room and prefixes");
  if (more?.saved) assert.deepEqual([...claimAbsorbed(withSavedGateway(server, { base_url: more.saved, ids: "as_named", models: {} }), undefined)].sort(), absorbed, "a runner's, over the claim");
});

test("a request can't carry the mark as a key of its own", () => assert.ok(!RUN_SECRETS.includes(MARK)));

test("a resumed run is told afresh who pays, by the runner that resumes it", { timeout: 60_000 }, async (t) => {
  const operator = { AGENTRUN_JEV_ROUTE: "operator_gateway", AGENTRUN_JEV_OPERATOR_KEY: "not-a-secret-operator", AGENT_MODEL_BASE_URL: GATEWAY };
  const [first, again] = await inRun(t, operator, { resumedWith: { ...operator, AGENTRUN_JEV_ROUTE: "run_gateway" } });
  assert.deepEqual([first.absorbed, again.absorbed], [SERVER, []]);
});
