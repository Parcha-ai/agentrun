// EXPERIMENTAL (AGENTRUN_EXPERIMENTAL_CODEX_TUI=1): the agent is the project. A pane of an agent mounts the agent's own
// workspace (workspace/paths.ts agentWorkspaceKey), not its run's folder; an agent has at most one live pane, and a second
// pane start answers the live one (Runs.create `pane`, race-safe in the store); and an agent may name its own repository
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

const boxed = (id, extra = {}) => agent(id, { computers: [{ kind: "sandbox", provider: "docker" }], ...extra });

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

test("a pane on an inline agent's run (POST /runs), Codex's or pi's, is refused, 422 on its pane field, and starts nothing: an inline start takes no one-live-pane hold, so its panes would share the agent's checkout", { timeout: 120_000 }, async (t) => {
  await fakeDocker(t);
  const server = await serve(t, { runner: false });
  const inline = (pane) => server.api("POST", "/runs", {
    external: { source: "src", kind: "coder", id: "7", version: 1 },
    definition: { name: "Coder 7", instructions: "Code.", skills: [], tools: [], computers: [{ kind: "sandbox", provider: "docker" }] },
    input: { content: pane ? "" : "Fix the failing test." },
    ...(pane ? { pane } : {}),
  });
  for (const cli of ["codex", "pi"]) {
    const refused = await inline(cli);
    assert.equal(refused.status, 422, `${cli}: ${JSON.stringify(refused.body)}`);
    assert.ok(JSON.stringify(refused.body).includes("a pane starts on a saved agent"), `${cli}: ${JSON.stringify(refused.body)}`);
  }
  assert.deepEqual((await server.api("GET", "/runs")).body.runs, [], "nothing started");
  const plain = await inline();
  assert.equal(plain.status, 202, `the same inline agent's run that is no pane starts: ${JSON.stringify(plain.body)}`);
});

test("one live pane per agent: a second pane start answers the live one (200, existing), a run that is no pane is untouched, and an ended pane makes room", { timeout: 120_000 }, async (t) => {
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

test("one live pane per agent, of one CLI: a pane start of the other CLI is refused (409), in words naming the live one's CLI, its run and how to stop it, and nothing is made", { timeout: 120_000 }, async (t) => {
  await fakeDocker(t);
  const server = await serve(t, { runner: false });
  for (const [agent, live, asked, words] of [
    ["coder", "codex", "pi", "This agent's live pane is a Codex session (run RUN): `agentrun codex` joins it. To start a pi pane instead, stop it first: `agentrun runs stop RUN`."],
    ["writer", "pi", "codex", "This agent's live pane is a pi session (run RUN): `agentrun pi` joins it. To start a Codex pane instead, stop it first: `agentrun runs stop RUN`."],
  ]) {
    assert.equal((await server.api("POST", "/agents", boxed(agent))).status, 201);
    const first = await server.api("POST", `/agents/${agent}/runs`, { input: { content: "" }, pane: live });
    assert.equal(first.status, 202, JSON.stringify(first.body));
    const refused = await server.api("POST", `/agents/${agent}/runs`, { input: { content: "" }, pane: asked });
    assert.deepEqual([refused.status, refused.body.error?.code, refused.body.error?.message], [409, "agent_not_runnable", words.replaceAll("RUN", first.body.run_id)], JSON.stringify(refused.body));
    const same = await server.api("POST", `/agents/${agent}/runs`, { input: { content: "" }, pane: live });
    assert.deepEqual([same.status, same.body.run_id, same.body.existing], [200, first.body.run_id, true], "a start of the live pane's own CLI still joins it");
    const runs = (await server.store.runs.list({ agentId: agent })).filter((row) => row.state !== "ended");
    assert.equal(runs.length, 1, "the refusal made no run");
  }
});

test("one live pane per agent holds under a race: pane starts sent at once make one run", { timeout: 120_000 }, async (t) => {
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
