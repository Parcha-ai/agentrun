// The browser next to a sandbox: an agent whose place is a sandbox (its shell in a box) may name `browser` too. The
// browser stays the runner's (the plane's vendor, opened on the keys the runner holds: no vendor key enters the box), and
// every file it writes or reads goes through the run's filed Workspace (browser-writes-no-follow.test.mjs holds those to
// the folder). Here: the save and the run's gate let it on every harness that binds the browser, capabilities no longer
// mark it runner-only, a new agent naming bash and browser is given the box, a screenshot a sandbox run takes is a file
// the agent's own tools in the box read back, and a sandbox run with the browser that is cancelled leaves no session open
// on the vendor. The box is the computer package's fake docker with a fake computerd (docker-host-fake.mjs): no Docker
// runs; the browser is the faux vendor (fixtures/faux-browser.mjs): no network and no key.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { closeOpenSessions, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { dockerHost } from "./docker-host-fake.mjs";
import { answerOffMachine } from "./fixtures/off-machine.mjs";
import { follow, journalOf, linkHarnesses, scratch, serve, withEnv } from "./support.mjs";

const { openSqliteStore } = await import("../dist/store/index.js");
const { putSealedKey } = await import("../dist/server-keys.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { CONFORMANCE_TIMING } = await import("../dist/runner/conformance/harness.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { cliRunSpecFromLaunch } = await import("../dist/runner/cli-run-spec.js");
const { FAUX_BROWSER_ENV } = await import("../dist/tools.js");
const { FAUX_ENV } = await import("../dist/model.js");
after(closeOpenSessions);
/** The claim's sweep of older sessions asks Browserbase's API on the test keys, and a harness's model proxy asks its
 *  vendor's: each answered here as unreachable, never sent. */
const offMachine = answerOffMachine(["api.browserbase.com", "api.openai.com", "api.anthropic.com"]);

const PROBE = new URL("./fixtures/faux-probe.mjs", import.meta.url).pathname;
const FAUX_BROWSER = new URL("./fixtures/faux-browser.mjs", import.meta.url).pathname;
const DOCKER = { mode: "sandbox", box: "docker" };
/** Test keys, no real ones. */
const BROWSERBASE = { BROWSERBASE_API_KEY: "fake-test-key", BROWSERBASE_PROJECT_ID: "fake-project" };
/** The harnesses that bind the plane's browser (tool-list.ts adapterBinds): pi natively, the CLI harnesses as host tools. */
const HARNESSES = ["pi", "codex", "claude-agent"];
/** The browser's tools as the plane's vendor offers them (pi-browser's contract), the faux vendor keeping downloads. */
const BROWSER_TOOLS = ["snapshot", "run", "screenshot", "browser_read", "browser_release", "browser_relaunch", "browser_request_handoff", "browser_downloads", "browser_upload"];
/** A test seal key, no real one. */
const SEAL_KEY = Buffer.alloc(32, 7);

// The Docker computer's daemon file, which the computer package's build:daemon makes with Go (CI's build job does).
const DAEMON = fileURLToPath(new URL("../../computer/dist/computerd-linux-amd64", import.meta.url));
const NO_DAEMON = !existsSync(DAEMON) && "no computerd-linux-amd64: run pnpm --filter @parcha/agentrun-computer run build:daemon (CI's build job does)";

/** A Docker host first on PATH whose computers run a fake computerd (the run's tools work in the box, /workspace the run's
 *  folder), docker listed in AGENTRUN_BOXES, and the browser's fake keys; the faux vendor's open sessions kept in a file. */
async function boxAndBrowser(t) {
  const host = dockerHost({ computerd: true });
  const state = join(await scratch(t), "faux-browser-state.json");
  withEnv(t, { PATH: `${host.dir}:${process.env.PATH}`, AGENTRUN_BOXES: "docker", FAUX_BROWSER_STATE: state, ...BROWSERBASE }, ["AGENTRUN_DOCKER_IMAGE", "AGENTRUN_BOX_ALLOW", "KERNEL_API_KEY", "FAUX_BROWSER_LOG"]);
  return { open: () => (existsSync(state) ? JSON.parse(readFileSync(state, "utf8")) : []) };
}

const definition = (id, extra = {}) => ({ definition: { id, name: id, instructions: "Probe.", place: DOCKER, tools: ["bash", "read", "write", "browser"], ...extra } });
const probe = async (api, agentId, plan) => {
  const run = await api("POST", `/agents/${agentId}/runs`, { input: { content: JSON.stringify({ probe: plan }) } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  return run.body;
};
function answers(data, runId) {
  return journalOf(data, runId)
    .flatMap((entry) => entry.model ?? [])
    .filter((message) => message.role === "toolResult")
    .map((message) => ({ tool: message.toolName, error: message.isError, text: (message.content ?? []).map((c) => c.text ?? "").join("") }));
}

test("the save's and the run's gate let the browser in a sandbox place on every harness that binds it, beside the box's shell", async () => {
  const { blockersOf } = await import("../dist/runnable.js");
  for (const harness of HARNESSES) {
    const revision = { kind: "agentic", instructions: "Browse.", harness, tools: ["bash", "read", "browser"], place: DOCKER };
    const env = { ...BROWSERBASE };
    const boxes = [{ id: "docker", available: true }];
    const blockers = await blockersOf(env, revision, {}, { offers: [{ id: harness, available: true }], boxes });
    const browser = blockers.filter((one) => one.tool === "browser");
    assert.deepEqual(browser.map((one) => one.message), [], `${harness}: nothing keeps the browser out of a sandbox place`);
    assert.ok(!blockers.some((one) => /sandbox place|outside the box|never runs? in one/.test(one.message)), `${harness}: ${JSON.stringify(blockers)}`);
  }
});

test("capabilities mark no tool runner-only: the browser is offered to an agent whose place is a sandbox", async (t) => {
  withEnv(t, BROWSERBASE, ["KERNEL_API_KEY"]);
  const { api } = await serve(t, { runner: false });
  const tools = (await api("GET", "/capabilities")).body.tools;
  const browser = tools.find((tool) => tool.name === "browser");
  assert.equal(browser.available, true, JSON.stringify(browser));
  assert.equal(browser.runner_only, undefined, "the browser is not runner-only");
  assert.deepEqual(tools.filter((tool) => "runner_only" in tool).map((tool) => tool.name), [], "no tool carries runner_only");
});

test("an agent whose place is the Docker box saves with bash and the browser, and its run starts in the box; a new agent naming both with no place is given the box", { timeout: 60_000 }, async (t) => {
  await boxAndBrowser(t);
  const { api } = await serve(t, { faux: PROBE, runner: false });
  const made = await api("POST", "/agents", definition("boxed"));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual(made.body.warnings ?? [], [], "no warning names the browser or the place");
  const run = await api("POST", "/agents/boxed/runs", { input: { content: "Browse." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  assert.deepEqual(run.body.place, DOCKER);
  // No place named: bash wants the box, and the browser no longer keeps the agent off it.
  const fresh = await api("POST", "/agents", { definition: { id: "fresh", name: "fresh", instructions: "Probe.", tools: ["bash", "browser"] } });
  assert.equal(fresh.status, 201, JSON.stringify(fresh.body));
  assert.deepEqual(fresh.body.definition.place, DOCKER, "given this server's default box");
  for (const harness of ["codex", "claude-agent"]) {
    const saved = await api("POST", "/agents", definition(`boxed-${harness}`, { harness }));
    assert.ok(!(saved.body.error?.fields ?? []).some((one) => /browser/.test(one.message ?? "")), `${harness}: ${JSON.stringify(saved.body)}`);
    assert.ok(!(saved.body.warnings ?? []).some((one) => /browser/.test(one.message ?? "")), `${harness}: ${JSON.stringify(saved.body.warnings)}`);
  }
});

/** The tools a run of a revision on `harness` in `place` is handed by the runner's spec builder: pi's from the model's
 *  first request (its browser is pi's native extension), a CLI harness's from its spec's session tools (host tools). The
 *  claim makes no computer here (no box), so bash is not among them; the launch's place is the one given all the same. */
async function specTools(t, harness, place) {
  const dir = await scratch(t);
  // Claude Code and Codex as their first-use installs lay them, from this checkout's own packages: no install runs.
  await linkHarnesses(dir);
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  for (const [name, value] of Object.entries(BROWSERBASE)) await putSealedKey(server, SEAL_KEY, name, value);
  // Codex runs OpenAI models alone, so its run names one and takes no faux model.
  const model = harness === "codex" ? { provider: "openai", modelId: "gpt-6.1-sol" } : { provider: "anthropic", modelId: "claude-sonnet-5.5" };
  await server.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Browse.", harness, tools: ["bash", "read", "browser"], place } });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Browse." }, title: "t", place, harness, model, plane: { browser: "browserbase" } } });
  await server.flush?.();
  const requests = [];
  let got;
  const seen = new Promise((resolve) => (got = resolve));
  const route = { model: "faux-1", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => "not-a-secret" }, fetch: async (url, init) => {
    const response = await origin(url, init);
    if (requests.length === 1) got(requests[0].tools?.map((tool) => tool.name) ?? []);
    return response;
  } };
  const origin = scriptedOrigin([{ say: "done" }], requests);
  const deps = { env: { ...(harness === "codex" ? { OPENAI_API_KEY: "not-a-secret" } : { [FAUX_ENV]: PROBE, ANTHROPIC_API_KEY: "not-a-secret" }), [FAUX_BROWSER_ENV]: FAUX_BROWSER }, data: dir, journal: (claim) => store.journal(claim), store, sealKey: SEAL_KEY, routeOf: async () => route, computerForClaim: async () => ({ release: async () => {} }),
    installSettled: async () => "installed" };
  const build = (given, run, claim) => harness === "pi" ? adapterRunSpecFromLaunch(given, run, deps, claim) : cliRunSpecFromLaunch(given, run, deps, claim).then((spec) => (got(spec.session.tools.map((tool) => tool.name)), spec), (error) => (got(Promise.reject(error)), Promise.reject(error)));
  const runner = startRunner({
    store, name: "runner-a", ...CONFORMANCE_TIMING, leaseMs: 30_000, stopMarginMs: 5_000,
    createLoop: createDispatchLoop({ launchOf: (runId) => store.runs.launch(runId), resolve: (name, given) => (name === harness ? createAdapterLoop((claim, run) => build(given, run, claim)) : undefined) }),
  });
  t.after(async () => {
    await runner.close().catch(() => {});
    await store.close().catch(() => {});
    await server.close().catch(() => {});
  });
  return seen;
}

for (const harness of HARNESSES) {
  test(`a sandbox-place run on ${harness} is handed the browser's tools by the runner, as a runner-place run is`, { timeout: 120_000 }, async (t) => {
    const boxed = await specTools(t, harness, DOCKER);
    const runner = await specTools(t, harness, { mode: "runner" });
    const browsing = (tools) => tools.filter((name) => BROWSER_TOOLS.includes(name));
    assert.deepEqual(browsing(boxed), browsing(runner), `${harness}: the same browser tools in a box as on the runner`);
    // Each harness gets the browser itself (snapshot, run, screenshot, read and the hand-over), each once.
    for (const name of BROWSER_TOOLS.filter((one) => one !== "browser_downloads")) assert.equal(boxed.filter((one) => one === name).length, 1, `${harness} is handed ${name} once: ${JSON.stringify(boxed)}`);
  });
}

test("a screenshot a sandbox run saves is a file the agent's own tools in the box read back, the capture's bytes, beside its evidence", { timeout: 120_000, skip: NO_DAEMON }, async (t) => {
  await boxAndBrowser(t);
  const { api, data } = await serve(t, { faux: PROBE, fauxBrowser: FAUX_BROWSER });
  assert.equal((await api("POST", "/agents", definition("shooter"))).status, 201);
  const plan = [
    { tool: "screenshot", args: { save_as: "shots/page.png" } },
    // In the box: the saved file is the filed capture, byte for byte, and both are there by the names the tool said.
    { tool: "bash", args: { command: "ls evidence && cmp shots/page.png evidence/0001-screenshot.png && echo same-bytes" } },
    { tool: "read", args: { path: "evidence/0001-screenshot.json" } },
  ];
  const run = await probe(api, "shooter", plan);
  assert.deepEqual(run.place, DOCKER);
  await follow(api, run.run_id, ["completed"], { deadlineMs: 90_000 });
  const said = answers(data, run.run_id);
  assert.deepEqual(said.map((one) => [one.tool, one.error]), plan.map((step) => [step.tool, false]), JSON.stringify(said));
  assert.match(said[0].text, /saved: shots\/page\.png/, said[0].text);
  assert.match(said[1].text, /0001-screenshot\.json\n0001-screenshot\.png\n[^]*same-bytes/, said[1].text);
  assert.match(said[2].text, /"tool":"screenshot"/, said[2].text);
});

test("a sandbox run with the browser that is cancelled while it holds a session leaves no session open on the vendor", { timeout: 120_000, skip: NO_DAEMON }, async (t) => {
  const vendor = await boxAndBrowser(t);
  const { api } = await serve(t, { faux: PROBE, fauxBrowser: FAUX_BROWSER });
  assert.equal((await api("POST", "/agents", definition("held"))).status, 201);
  // A session opened, then a command in the box that outlasts the test: the run is cancelled while both are held.
  const run = await probe(api, "held", [{ tool: "snapshot", args: {} }, { tool: "bash", args: { command: "sleep 300" } }]);
  const end = Date.now() + 60_000;
  while (vendor.open().length === 0) {
    assert.ok(Date.now() < end, "the run opened a session");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal((await api("POST", `/runs/${run.run_id}/cancel`)).status < 300, true, "the run is cancelled");
  await follow(api, run.run_id, ["cancelled", "stopped", "failed", "completed"], { deadlineMs: 60_000 });
  const settled = Date.now() + 30_000;
  while (vendor.open().length > 0 && Date.now() < settled) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(vendor.open(), [], "no session left open on the vendor");
});

// Last: every fetch above to a vendor's API was answered here (answerOffMachine), so the rows ran with no network and
// no real key, and none went anywhere else.
test("no test here leaves this machine", () => {
  assert.deepEqual(offMachine.refused, [], "every fetch off this machine is one answered here");
});
