// EXPERIMENTAL (AGENTRUN_EXPERIMENTAL_CODEX_TUI=1): the agent is the project. A pane of an agent mounts the agent's own
// workspace (workspace/paths.ts agentWorkspaceKey), not its run's folder; by default an agent has at most one live pane
// (AGENTRUN_PANES_PER_AGENT unset, and held at 1 while every pane mounts that one folder: pane-names.ts), a second pane
// start answers the live one (Runs.create `pane`, race-safe in the store), and a start of another name is refused
// (pane_limit); and an agent may name its own repository
// (its definition's `repo`), which joins the ones its GitHub triggers bind it to (run-repo.ts bindingOf).
import assert from "node:assert/strict";
import { test } from "node:test";

process.env.AGENTRUN_EXPERIMENTAL_CODEX_TUI = "1";

const { agentDirName, agentWorkspaceFolder, agentWorkspaceKey, runKey } = await import("../dist/workspace/paths.js");
const { openRunWorkspace } = await import("../dist/workspace/run-workspace.js");
const { localFolderOf } = await import("../dist/workspace/local.js");
const { bindingOf, repoOf } = await import("../dist/run-repo.js");
const { readLaunchBody } = await import("../dist/run-launch.js");
const { agent, scratch, serve, withEnv } = await import("./support.mjs");
const { schemaProblems } = await import("./schema-support.mjs");
const { mkdir, writeFile } = await import("node:fs/promises");
const { join } = await import("node:path");

const FAKE_DOCKER = new URL("./fixtures/fake-docker.mjs", import.meta.url).pathname;
/** A fake docker first on PATH and Docker's box listed (docker-by-default.test.mjs's): a pane's agent has a sandbox computer,
 *  and with no runner here none is ever started. */
async function fakeDocker(t) {
  const dir = await scratch(t);
  const bin = join(dir, "bin");
  const state = join(dir, "state");
  await mkdir(bin);
  await mkdir(state);
  await writeFile(join(bin, "docker"), `#!/bin/sh\nexport FAKE_DOCKER_STATE='${state}'\nexec '${process.execPath}' '${FAKE_DOCKER}' "$@"\n`, { mode: 0o755 });
  withEnv(t, { PATH: `${bin}:${process.env.PATH}`, FAKE_DOCKER_STATE: state, AGENTRUN_BOXES: "docker" }, ["AGENTRUN_DOCKER_IMAGE", "AGENTRUN_BOX_ALLOW", "DAYTONA_API_KEY"]);
}

test("an agent's workspace is one folder per agent, beside its runs, never a run's", () => {
  assert.equal(agentWorkspaceKey("Coder"), `agents/${agentDirName("Coder")}/workspace`);
  assert.notEqual(agentWorkspaceKey("Coder"), agentWorkspaceKey("coder"), "ids that differ in case never share a folder");
  assert.ok(!runKey("Coder", "run-1").startsWith(agentWorkspaceKey("Coder")), "no run's folder is under it");
  assert.equal(agentWorkspaceFolder("/data", "Coder"), `/data/disk/${agentWorkspaceKey("Coder")}`);
  assert.throws(() => agentWorkspaceKey("../x"), /not a agent id/);
});

test("openRunWorkspace opens the agent's workspace when asked, the run's folder otherwise (Mode 1)", async (t) => {
  const { mkdtemp, rm, stat } = await import("node:fs/promises");
  const data = await mkdtemp(join(process.env.TMPDIR ?? "/tmp", "agent-ws-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  const log = () => {};
  const agentWs = await openRunWorkspace({ mode: 1, folder: "agent", agentId: "coder", runId: "run-1", data, log });
  assert.equal(localFolderOf(agentWs.workspace), agentWorkspaceFolder(data, "coder"));
  assert.ok((await stat(agentWorkspaceFolder(data, "coder"))).isDirectory(), "made at the claim");
  const again = await openRunWorkspace({ mode: 1, folder: "agent", agentId: "coder", runId: "run-2", data, log });
  assert.equal(localFolderOf(again.workspace), localFolderOf(agentWs.workspace), "a second run of the agent opens the same folder");
  const own = await openRunWorkspace({ mode: 1, agentId: "coder", runId: "run-1", data, log });
  assert.notEqual(localFolderOf(own.workspace), localFolderOf(agentWs.workspace), "a run that is no pane keeps its own folder");
});

test("an agent's own repository joins its triggers' binding; a start with no repo takes it when it is the one", () => {
  const trigger = (repos) => ({ source: { kind: "github", accept: [{ event: "push", where: [{ pointer: "/repository/full_name", in: repos }] }] }, target: { kind: "start_run", agent_id: "a" } });
  assert.deepEqual(bindingOf([], "a", "acme/widgets"), { repos: ["acme/widgets"], open: false });
  assert.deepEqual(repoOf(bindingOf([], "a", "acme/widgets"), undefined, false), { repo: "acme/widgets" }, "bound to exactly one: the default");
  assert.deepEqual(bindingOf([trigger(["acme/gears"])], "a", "acme/widgets"), { repos: ["acme/widgets", "acme/gears"], open: false }, "the union");
  assert.deepEqual(bindingOf([trigger(["Acme/Widgets"])], "a", "acme/widgets").repos, ["acme/widgets"], "the same repository once, case aside");
  assert.deepEqual(repoOf(bindingOf([trigger(["acme/gears"])], "a", "acme/widgets"), undefined, false), {}, "two: no default");
  assert.deepEqual(repoOf(bindingOf([trigger(["acme/gears"])], "a", "acme/widgets"), "acme/widgets", false), { repo: "acme/widgets" });
  assert.deepEqual(bindingOf([], "a", undefined), { repos: [], open: false });
});

const boxed = (id, extra = {}) => agent(id, { computer: { kind: "sandbox", provider: "docker" }, ...extra });

test("an agent's definition names its repository: kept by an edit that leaves it out, cleared by null, refused unless owner/name", { timeout: 120_000 }, async (t) => {
  await fakeDocker(t);
  const server = await serve(t, { runner: false });
  const made = await server.api("POST", "/agents", boxed("coder", { repo: "acme/widgets" }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const read = async () => (await server.api("GET", "/agents/coder")).body.definition;
  assert.equal((await read()).repo, "acme/widgets");
  const edited = await server.api("PUT", "/agents/coder/definition", { definition: { ...boxed("coder").definition, version: 2, instructions: "Answer well." } });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.equal((await read()).repo, "acme/widgets", "an edit that leaves it out keeps it");
  // A start with no repo runs against it, the agent's one repository.
  const run = await server.api("POST", "/agents/coder/runs", { input: { content: "Fix the build." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  assert.equal(readLaunchBody((await server.store.runs.launch(run.body.run_id)).body).repo, "acme/widgets");
  const cleared = await server.api("PUT", "/agents/coder/definition", { definition: { ...boxed("coder").definition, version: 3, repo: null } });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  assert.equal((await read()).repo, undefined, "null clears it");
  for (const wrong of ["acme", "acme/widgets/x", "acme/..", "-acme/widgets", 7]) {
    const refused = await server.api("POST", "/agents", boxed(`bad-${String(wrong).replace(/[^a-z0-9]/gi, "")}`, { repo: wrong }));
    assert.equal(refused.status, 422, `${JSON.stringify(wrong)}: ${JSON.stringify(refused.body)}`);
    assert.ok(JSON.stringify(refused.body).includes("repo"), JSON.stringify(refused.body));
  }
});

test("a Codex pane on an inline agent's run (POST /runs) is refused, 422 on its pane field, and starts nothing: an inline start takes no one-live-pane hold, so its panes would share the agent's checkout", { timeout: 120_000 }, async (t) => {
  await fakeDocker(t);
  const server = await serve(t, { runner: false });
  const inline = (pane) => server.api("POST", "/runs", {
    external: { source: "src", kind: "coder", id: "7", version: 1 },
    definition: { name: "Coder 7", instructions: "Code.", skills: [], tools: [], computer: { kind: "sandbox", provider: "docker" } },
    input: { content: pane ? "" : "Fix the failing test." },
    ...(pane ? { pane } : {}),
  });
  const refused = await inline("codex");
  assert.equal(refused.status, 422, JSON.stringify(refused.body));
  assert.ok(JSON.stringify(refused.body).includes("a pane starts on a saved agent"), JSON.stringify(refused.body));
  assert.deepEqual((await server.api("GET", "/runs")).body.runs, [], "nothing started");
  const plain = await inline();
  assert.equal(plain.status, 202, `the same inline agent's run that is no pane starts: ${JSON.stringify(plain.body)}`);
});

test("by default one live pane per agent: a second pane start answers the live one (200, existing), a run that is no pane is untouched, and an ended pane makes room", { timeout: 120_000 }, async (t) => {
  await fakeDocker(t);
  const server = await serve(t, { runner: false });
  assert.equal((await server.api("POST", "/agents", boxed("coder"))).status, 201);
  const pane = () => server.api("POST", "/agents/coder/runs", { input: { content: "" }, pane: "codex" });
  const first = await pane();
  assert.equal(first.status, 202, JSON.stringify(first.body));
  assert.equal(first.body.existing, undefined, "a new pane is not an existing one");
  const second = await pane();
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal(second.body.run_id, first.body.run_id, "the live pane is answered");
  assert.equal(second.body.existing, true);
  const plain = await server.api("POST", "/agents/coder/runs", { input: { content: "Fix the build." } });
  assert.equal(plain.status, 202, "a run that is no pane starts as before");
  assert.notEqual(plain.body.run_id, first.body.run_id);
  assert.equal(plain.body.existing, undefined);
  // The run read says which CLI a pane is a session of (Run.pane: a client offers no message box for it, as the server
  // takes none), on the start's answer and on GET; a run that is no pane says none.
  assert.deepEqual([first.body.pane, second.body.pane, (await server.api("GET", `/runs/${first.body.run_id}`)).body.pane], ["codex", "codex", "codex"]);
  assert.deepEqual([plain.body.pane, (await server.api("GET", `/runs/${plain.body.run_id}`)).body.pane], [undefined, undefined]);
  // Ended (by a runner's claim, as a stop ends it: no runner is here), the pane makes room for a new one.
  const claim = await server.store.claim(first.body.run_id, "runner-t");
  assert.ok(claim, "the pane is claimed");
  await server.store.runs.update(claim, { state: "stopped", outcome: "cancelled", summary: "stopped by a person" });
  const third = await pane();
  assert.equal(third.status, 202, JSON.stringify(third.body));
  assert.notEqual(third.body.run_id, first.body.run_id, "a new pane once the old one ended");
});

for (const live of [false, true]) {
  test(live ? "command_seconds is refused before joining a live pane" : "command_seconds is refused before creating a pane", { timeout: 120_000 }, async (t) => {
    await fakeDocker(t);
    const { api } = await serve(t, { runner: false });
    assert.equal((await api("POST", "/agents", boxed("coder"))).status, 201);
    const path = "/agents/coder/runs";
    const pane = { input: { content: "" }, pane: "codex" };
    const runs = [];
    if (live) {
      const first = await api("POST", path, pane);
      assert.equal(first.status, 202, JSON.stringify(first.body));
      runs.push(first.body.run_id);
    }
    const refused = await api("POST", path, { ...pane, command_seconds: 90 });
    assert.equal(refused.status, 400);
    assert.deepEqual(refused.body.error.fields, [{ field: "command_seconds", reason: "not_allowed", message: "command_seconds can't be used with pane." }]);
    assert.equal(refused.body.run_id, undefined);
    assert.equal(refused.body.pane, undefined);
    assert.equal(refused.body.existing, undefined);
    assert.deepEqual((await api("GET", "/runs")).body.runs.map(run => run.run_id), runs);
  });
}

test("a run without a pane keeps command_seconds while a pane is live", { timeout: 120_000 }, async (t) => {
  await fakeDocker(t);
  const { api, store } = await serve(t, { runner: false });
  assert.equal((await api("POST", "/agents", boxed("coder"))).status, 201);
  const path = "/agents/coder/runs";
  const pane = await api("POST", path, { input: { content: "" }, pane: "codex" });
  assert.equal(pane.status, 202, JSON.stringify(pane.body));
  const run = await api("POST", path, { input: { content: "Fix the build." }, command_seconds: 90 });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  assert.notEqual(run.body.run_id, pane.body.run_id);
  assert.equal(readLaunchBody((await store.runs.launch(run.body.run_id)).body).commandSeconds, 90);
});

test("a retired pane kind cannot start a run or join a live Codex pane", { timeout: 120_000 }, async (t) => {
  await fakeDocker(t);
  const server = await serve(t, { runner: false });
  assert.equal((await server.api("POST", "/agents", boxed("coder"))).status, 201);
  const start = (pane) => server.api("POST", "/agents/coder/runs", { input: { content: "" }, pane });
  const refused = async () => {
    for (const pane of ["pi", "claude", "agy"]) {
      const response = await start(pane);
      assert.equal(response.status, 422, JSON.stringify(response.body));
      assert.match(JSON.stringify(response.body), /not_an_option/);
    }
  };
  await refused();
  assert.equal((await server.store.runs.list({ agentId: "coder" })).length, 0);
  const first = await start("codex");
  assert.equal(first.status, 202, JSON.stringify(first.body));
  await refused();
  const same = await start("codex");
  assert.deepEqual([same.status, same.body.run_id, same.body.existing], [200, first.body.run_id, true]);
  assert.equal((await server.store.runs.list({ agentId: "coder" })).length, 1);
});

test("by default one live pane per agent holds under a race: pane starts sent at once make one run", { timeout: 120_000 }, async (t) => {
  await fakeDocker(t);
  const server = await serve(t, { runner: false });
  assert.equal((await server.api("POST", "/agents", boxed("coder"))).status, 201);
  const answers = await Promise.all(Array.from({ length: 6 }, () => server.api("POST", "/agents/coder/runs", { input: { content: "" }, pane: "codex" })));
  const ids = new Set(answers.map((a) => a.body.run_id));
  assert.equal(ids.size, 1, `one pane: ${JSON.stringify(answers.map((a) => [a.status, a.body.run_id ?? a.body]))}`);
  assert.deepEqual(answers.map((a) => a.status).sort(), [200, 200, 200, 200, 200, 202]);
  assert.equal(answers.filter((a) => a.body.existing === true).length, 5);
  const panes = (await server.store.runs.list({ agentId: "coder" })).filter((row) => row.state !== "ended");
  assert.equal(panes.length, 1, "the store holds one run");
});

test("a pane start with pane_name joins that live pane (200, existing), one with none joins the newest; GET /agents/{id}/panes lists each with its name, run, CLI, state and folder", { timeout: 120_000 }, async (t) => {
  await fakeDocker(t);
  const server = await serve(t, { runner: false });
  assert.equal((await server.api("POST", "/agents", boxed("coder"))).status, 201);
  const empty = await server.api("GET", "/agents/coder/panes");
  assert.deepEqual([empty.status, empty.body], [200, { panes: [], max_panes: 1 }], JSON.stringify(empty.body));
  const start = (extra = {}) => server.api("POST", "/agents/coder/runs", { input: { content: "" }, pane: "codex", ...extra });
  const first = await start({ pane_name: "main" });
  assert.equal(first.status, 202, JSON.stringify(first.body));
  const byName = await start({ pane_name: "main" });
  assert.deepEqual([byName.status, byName.body.run_id, byName.body.existing], [200, first.body.run_id, true], "a start of its name joins it");
  const unnamed = await start();
  assert.deepEqual([unnamed.status, unnamed.body.run_id, unnamed.body.existing], [200, first.body.run_id, true], "a start with no name joins the newest live pane");
  const listed = await server.api("GET", "/agents/coder/panes");
  assert.deepEqual(listed.body, { panes: [{ name: "main", run_id: first.body.run_id, cli: "codex", state: "queued", stopping: false, folder: agentWorkspaceKey("coder") }], max_panes: 1 });
  assert.equal((await server.api("GET", "/agents/nobody/panes")).status, 404);
  // The name is checked with the body's fields, and only beside pane.
  for (const [body, reason] of [[{ input: { content: "" }, pane: "codex", pane_name: "Feat X" }, "wrong_type"], [{ input: { content: "Fix it." }, pane_name: "main" }, "not_an_option"]]) {
    const refused = await server.api("POST", "/agents/coder/runs", body);
    assert.deepEqual([refused.status, refused.body.error?.fields?.[0]?.field, refused.body.error?.fields?.[0]?.reason], [422, "pane_name", reason], JSON.stringify(refused.body));
  }
});

test("a second pane name past the maximum is 409 pane_limit, naming each live pane, nothing made; AGENTRUN_PANES_PER_AGENT above 1 is held at 1 while every pane mounts the agent's one folder", { timeout: 120_000 }, async (t) => {
  await fakeDocker(t);
  withEnv(t, { AGENTRUN_PANES_PER_AGENT: "4" });
  const server = await serve(t, { runner: false });
  assert.equal((await server.api("POST", "/agents", boxed("coder"))).status, 201);
  const first = await server.api("POST", "/agents/coder/runs", { input: { content: "" }, pane: "codex" });
  assert.equal(first.status, 202, JSON.stringify(first.body));
  const refused = await server.api("POST", "/agents/coder/runs", { input: { content: "" }, pane: "codex", pane_name: "feat-x" });
  assert.deepEqual([refused.status, refused.body.error?.code, refused.body.error?.details], [409, "pane_limit", { max_panes: 1, panes: [{ name: "main", run_id: first.body.run_id }] }], JSON.stringify(refused.body));
  assert.match(refused.body.error.message, /maximum of 1: main \(run [^)]+\)\. Join one with its pane_name/);
  const doc = await (await fetch(`${server.baseUrl}/openapi.json`)).json();
  assert.deepEqual(schemaProblems(doc, doc.components.schemas.Error, refused.body), [], JSON.stringify(refused.body));
  assert.deepEqual(schemaProblems(doc, doc.components.schemas.ErrorBody.properties.details["x-agentrun-serve-details"].pane_limit, refused.body.error.details), [], "pane_limit's declared details");
  assert.equal((await server.store.runs.list({ agentId: "coder" })).filter((row) => row.state !== "ended").length, 1, "the refusal made no run");
  assert.equal((await server.api("GET", "/agents/coder/panes")).body.max_panes, 1);
});
