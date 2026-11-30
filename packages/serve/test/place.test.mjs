// The place a revision names: runner, or sandbox with its box. A revision keeps the place it names, an explicit runner included; one that names none keeps none, so a revision written before the field reads and
// runs as it did. A box this server does not have (none here: no box is enabled) saves with a warning, and a run of it is
// refused 409 agent_not_runnable naming the box. A workflow's place is runner or none. Capabilities lists the modes, the
// default and each box. (boxed-tools.test.mjs runs in one.)
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { PROVIDERS } from "@parcha/agentrun-computer";
import { commitAgent, createAgent, getAgent } from "../dist/agents-store.js";
import { sourceSnapshotDigest } from "../dist/native/source-snapshot-types.js";
import { sourceWorkspace } from "../dist/source-sync/workspace.js";
import { commitSourceSnapshot } from "../dist/source-sync/snapshots.js";
import { BOX_IDS } from "../dist/place-offers.js";
import { agent, flowAgent, follow, serve, withEnv } from "./support.mjs";
import { storeOn } from "./store-helpers.mjs";

const storedBodies = (data) => {
  const db = new DatabaseSync(join(data, "store.sqlite"), { readOnly: true });
  try {
    return db.prepare("SELECT body FROM revisions ORDER BY created_at, rowid").all().map((row) => JSON.parse(row.body));
  } finally {
    db.close();
  }
};

const BOXED = [
  { mode: "sandbox", box: "docker" },
  { mode: "sandbox", box: "modal" },
  { mode: "sandbox", box: "daytona" },
];

test("a definition that names no place stores none, answers none, and runs as before", async (t) => {
  const { api, data } = await serve(t);
  const made = await api("POST", "/agents", agent("plain"));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual(made.body.warnings, []);
  assert.equal("place" in made.body.definition, false, "no resolved default is echoed");
  assert.equal("place" in (await api("GET", "/agents/plain")).body.definition, false);
  assert.equal("place" in (await api("GET", "/agents/plain/revisions")).body.revisions[0].definition, false);
  assert.ok(storedBodies(data).every((body) => !("place" in body)), "nothing stored, so the revision id is the one it had before the field");
  const run = await api("POST", "/agents/plain/runs", { input: { content: "What is six times seven?" } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  await follow(api, run.body.run_id, ["completed"]);
});

test("an explicit runner place is stored and echoed, is another revision than none, and runs", async (t) => {
  const { api, data } = await serve(t);
  const plain = await api("POST", "/agents", agent("plain"));
  const made = await api("POST", "/agents", agent("runner", { place: { mode: "runner" } }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual(made.body.warnings, []);
  assert.deepEqual(made.body.definition.place, { mode: "runner" });
  assert.notEqual(made.body.revision, plain.body.revision);
  assert.deepEqual(storedBodies(data).map((body) => body.place).filter(Boolean), [{ mode: "runner" }], "the explicit runner survives: the default is the host's");
  const run = await api("POST", "/agents/runner/runs", { input: { content: "What is six times seven?" } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  await follow(api, run.body.run_id, ["completed"]);
});

test("a sandbox place on each box is stored and echoed as given on an agentic revision; a workflow revision's is a 422, and nothing is saved", async (t) => {
  const { api, data } = await serve(t);
  for (const [index, place] of BOXED.entries()) {
    const made = await api("POST", "/agents", agent(`boxed-${index}`, { place }));
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.deepEqual(made.body.definition.place, place);
    assert.deepEqual((await api("GET", `/agents/boxed-${index}`)).body.definition.place, place);
    assert.deepEqual((await api("GET", `/agents/boxed-${index}/revisions`)).body.revisions[0].definition.place, place);
  }
  const flow = await api("POST", "/agents", flowAgent("flow", undefined, { place: { mode: "sandbox", box: "docker" } }));
  assert.deepEqual([flow.status, flow.body.error?.fields?.map((f) => [f.field, f.reason])], [422, [["definition.place", "not_an_option"]]], JSON.stringify(flow.body));
  assert.match(flow.body.error.fields[0].message, /A workflow runs on the runner here/);
  assert.equal((await api("POST", "/agents", flowAgent("flow-runner", undefined, { place: { mode: "runner" } }))).status, 201, "a workflow on the runner saves");
  assert.deepEqual(storedBodies(data).map((body) => body.place), [...BOXED, { mode: "runner" }]);
});

test("a place of the wrong shape is a 422 at definition.place with a plain message, on a create and an edit, and nothing is saved", async (t) => {
  const { api } = await serve(t);
  const bad = [
    ["runner", "wrong_type", /is an object/],
    [null, "wrong_type", /is an object/],
    [{}, "missing", /mode is one of runner, sandbox/],
    [{ mode: "elsewhere" }, "not_an_option", /mode is one of runner, sandbox/],
    [{ mode: "tool-box", box: "docker" }, "not_an_option", /mode is one of runner, sandbox/],
    [{ mode: "sandbox" }, "missing", /names its box: one of docker, daytona, modal, e2b, /],
    [{ mode: "sandbox", box: "podman" }, "not_an_option", /box is one of docker, daytona, modal, e2b, /],
    [{ mode: "sandbox", box: "bwrap" }, "not_an_option", /box is one of docker, daytona, modal, e2b, /],
    [{ mode: "runner", box: "docker" }, "not_allowed", /runner place uses no box/],
    [{ mode: "runner", home: "/data" }, "not_allowed", /keeps only mode and box, not home/],
    [{ mode: "sandbox", box: "docker", region: "eu" }, "not_allowed", /keeps only mode and box, not region/],
  ];
  for (const [index, [place, reason, message]] of bad.entries()) {
    const made = await api("POST", "/agents", agent(`bad-${index}`, { place }));
    assert.equal(made.status, 422, JSON.stringify(made.body));
    const issue = made.body.error.fields.find((i) => i.field === "definition.place");
    assert.equal(issue?.reason, reason, JSON.stringify(made.body));
    assert.match(issue.message, message);
  }
  assert.equal((await api("GET", "/agents")).body.agents.length, 0);
  const made = await api("POST", "/agents", agent("good"));
  const edit = await api("PUT", "/agents/good/definition", { definition: { instructions: "Answer.", place: { mode: "tool-box", box: "docker" } } }, { "if-match": `"${made.body.revision}"` });
  assert.equal(edit.status, 422, JSON.stringify(edit.body));
  assert.ok(edit.body.error.fields.some((i) => i.field === "definition.place" && i.reason === "not_an_option"));
  assert.equal((await api("GET", "/agents/good")).body.revisions, 1);
});

test("a sandbox place this server can't run saves with a warning that names the fix, and a run of it is 409 agent_not_runnable in the same words: nothing starts", async (t) => {
  const { api } = await serve(t);
  // A place is its computer setting's view (computer-setting.ts), so it is checked as the run's claim resolves it
  // (resolve-computer.ts computerReadiness): no such provider, Mode 1's Docker-only sandbox, or the Docker box's own
  // reason (with the box it names, `box`), each naming what to do.
  const SETTINGS = "for this agent's computer in Settings → Computers";
  // Under --faux (every served test's), its sandboxes are offered beside the package's.
  const SANDBOXES = [...PROVIDERS.filter((one) => one.kinds.includes("sandbox")).map((one) => one.label), "Faux sandbox", "Faux broken"].join(", ");
  for (const [id, body, words, box] of [
    ["sandboxed", agent("sandboxed", { place: { mode: "sandbox", box: "daytona" } }), `Mode 1 runs a sandbox only on Docker: a Daytona sandbox can't reach the run's folder on this machine. Pick Docker ${SETTINGS}, or another kind of computer.`, undefined],
    ["docked", agent("docked", { place: { mode: "sandbox", box: "docker" } }), "This agent's computer is a Docker sandbox, and this server cannot run it: not enabled on this server: start AgentRun with AGENTRUN_BOXES=docker.", "docker"],
  ]) {
    const made = await api("POST", "/agents", body);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.deepEqual(made.body.warnings.map((w) => [w.field, w.reason, w.message]), [["definition.computer", "not_set_up_here", words]]);
    const run = await api("POST", `/agents/${id}/runs`, { input: { content: "hi" } });
    assert.equal(run.status, 409, JSON.stringify(run.body));
    assert.equal(run.body.error.code, "agent_not_runnable");
    assert.equal(run.body.error.details.box, box);
    assert.equal(run.body.error.message, made.body.warnings[0].message, "the 409 says what the warning said");
  }
  assert.equal((await api("GET", "/runs")).body.runs.length, 0, "no run started");
});

test("an edit that names no place keeps the agent's; one that names another place moves it; an explicit runner stays through an edit", async (t) => {
  const { api } = await serve(t);
  let current = (await api("POST", "/agents", agent("kept", { place: { mode: "sandbox", box: "docker" } }))).body;
  const edit = async (definition) => {
    const answer = await api("PUT", "/agents/kept/definition", { definition }, { "if-match": `"${current.revision}"` });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    current = answer.body;
    return answer.body;
  };
  const kept = await edit({ instructions: "Answer briefly." });
  assert.deepEqual(kept.definition.place, { mode: "sandbox", box: "docker" }, "absent on an edit: unchanged");
  assert.deepEqual(kept.warnings.map((w) => w.field), ["definition.computer"], "and still warned of, as its computer setting");
  const moved = await edit({ instructions: "Answer briefly.", place: { mode: "runner" } });
  assert.deepEqual(moved.definition.place, { mode: "runner" });
  assert.deepEqual(moved.warnings, []);
  assert.deepEqual((await edit({ instructions: "Answer at length." })).definition.place, { mode: "runner" }, "and runner stays runner, never dropped for the default");
});

test("an edit identical to the current revision is a no-op, whether it names the place or leaves it out", async (t) => {
  const { api } = await serve(t);
  const made = (await api("POST", "/agents", agent("same", { place: { mode: "sandbox", box: "docker" } }))).body;
  for (const definition of [{ instructions: "Answer.", place: { box: "docker", mode: "sandbox" } }, { instructions: "Answer." }]) {
    const again = await api("PUT", "/agents/same/definition", { definition }, { "if-match": `"${made.revision}"` });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.revision, made.revision, JSON.stringify(definition));
    assert.equal(again.body.revisions, 1);
  }
});

test("an edit without If-Match that another edit overtakes while it is checked is built again on the new current revision: it never restores the place or harness it read", async (t) => {
  const { store } = await storeOn(t);
  const made = await createAgent(store, { definition: { id: "raced", name: "raced", instructions: "Answer.", place: { mode: "runner" } } });
  let overtaken = false;
  const checked = [];
  const edited = await commitAgent(store, made, { definition: { instructions: "Answer briefly." } }, {
    check: async (revision) => {
      checked.push(revision.body.place);
      if (overtaken) return;
      overtaken = true;
      await commitAgent(store, await getAgent(store, "raced"), { definition: { instructions: "Answer.", place: { mode: "sandbox", box: "docker" }, harness: "codex" } });
    },
  });
  assert.equal(edited.revision.body.instructions, "Answer briefly.");
  assert.deepEqual(edited.revision.body.place, { mode: "sandbox", box: "docker" }, "the place of the revision it commits on, not the one it first read");
  assert.equal(edited.revision.body.harness, "codex");
  assert.deepEqual(checked, [{ mode: "runner" }, { mode: "sandbox", box: "docker" }], "and the revision it commits is the one it checked");
  assert.equal(edited.revisions, 3);
});

test("capabilities lists the place modes, this host's default, and each box: none is enabled on this server", async (t) => {
  const { api } = await serve(t);
  const { places } = (await api("GET", "/capabilities")).body;
  assert.deepEqual(Object.keys(places), ["modes", "default_place", "default_reason", "boxes", "allow"]);
  assert.deepEqual(places.modes, ["runner", "sandbox"], "one boxed mode: no tool-box");
  assert.equal(places.default_place, null, "no docker here, and the runner has no shell: no default place, so a new agent names its own");
  assert.deepEqual(places.boxes.map((b) => [b.id, b.available]), [["docker", false], ["daytona", false], ["modal", false], ["e2b", false], ["agent37", false], ["morph", false], ["cloudflare", false], ["fly", false], ["render", false], ["boxd", false], ["groundbox", false], ["vercel", false], ["sprites", false], ["instabox", false], ["northflank", false]]);
  for (const box of places.boxes) assert.equal(box.reason, `not enabled on this server: start AgentRun with AGENTRUN_BOXES=${box.id}`);
});

test("one box table: capabilities' boxes, a place's 422 and every box enum of the OpenAPI document come from the box registry's ids", async (t) => {
  const { api } = await serve(t);
  assert.deepEqual((await api("GET", "/capabilities")).body.places.boxes.map((b) => b.id), [...BOX_IDS]);
  const refused = await api("POST", "/agents", agent("podman", { place: { mode: "sandbox", box: "podman" } }));
  assert.equal(refused.status, 422);
  assert.equal(refused.body.error.fields[0].message, `definition.place.box is one of ${BOX_IDS.join(", ")}`);
  const doc = (await api("GET", "/openapi.json")).body;
  const enums = [];
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node.enum) && node.enum.includes("docker")) enums.push(node.enum);
    for (const value of Object.values(node)) walk(value);
  };
  walk(doc);
  assert.ok(enums.length >= 4, `the place box (definition and run), capabilities' boxes and a refusal's box: ${enums.length}`);
  for (const values of enums) assert.deepEqual(values, [...BOX_IDS]);
});

test("a moved source with only a legacy sandbox place refuses Mode 1 Daytona before any run or project is persisted", async t => {
  withEnv(t, { AGENTRUN_BOXES: 'daytona', DAYTONA_API_KEY: 'fake-test-key' }, ['ARCHIL_API_KEY']);
  const s = await serve(t, { runner: false });
  const captured = { version: 1, complete: true, scope: 'setup', source: { runtime: 'pi', machine_id: 'fixture', project: '/fixture/setup', selector: { kind: 'project' } },
    entries: [], blobs: {}, instructions: { text: 'Read the setup.', layers: [] }, skills: [],
    configuration: { model: 'fixture', tools: [], permissions: {}, credentials: [] }, project: { git: null }, blockers: [] };
  captured.digest = sourceSnapshotDigest(captured);
  await s.store.agents.create({ id: 'legacy-source', name: 'Legacy source' }, { id: 'source-revision', kind: 'agentic', body: {
    instructions: 'Read the setup.', tools: ['read'], harness: 'pi', place: { mode: 'sandbox', box: 'daytona' },
    sourceSync: { id: 'a'.repeat(64), snapshot: captured.digest, project: captured.digest, configuration: 'c'.repeat(64) },
  } });
  const cache = await sourceWorkspace(s.store, 'legacy-source', { data: s.data, sealKey: Buffer.alloc(32, 7), env: {} });
  await commitSourceSnapshot(cache.workspace, captured); await cache.end();
  const files = (await readdir(s.data, { recursive: true })).sort();
  const result = await s.api('POST', '/agents/legacy-source/runs', { input: { content: 'Read the setup.' } });
  assert.equal(result.status, 409, JSON.stringify(result.body));
  assert.equal(result.body.error.code, 'agent_not_runnable');
  assert.match(result.body.error.message, /Mode 1 runs a sandbox only on Docker/);
  assert.equal((await s.api('GET', '/agents/legacy-source/runs')).body.runs.length, 0, 'nothing was admitted');
  assert.deepEqual((await readdir(s.data, { recursive: true })).sort(), files, 'no project or run folder was prepared');
  assert.deepEqual(await s.store.runs.projectCheckpoints({ agentId: 'legacy-source' }), [], 'no uncertain checkpoint needs later review');
  assert.equal((await s.store.agents.get('legacy-source')).currentRevision, 'source-revision');
});
