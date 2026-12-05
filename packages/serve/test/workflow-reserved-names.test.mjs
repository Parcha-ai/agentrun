// A label, an `as`, a `failedAs` or a route branch that is a reserved name (Object.prototype's own names, and
// "prototype"), or a label holding "/" (a run names a child workflow's steps `<child>/<step>`): a save refuses it, on
// create and on edit, saying to rename it. A document stored before that still runs:
// its start and every resume take it, and the run carries one plain warning, a phase row on its timeline. Its reads are of
// the state's and the route's own keys: the user's "constructor" branch is the one taken, a node labelled toString is the
// key a later node reads, and a read of "constructor" that nothing wrote is unset.
import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { reservedNamesNote } from "../dist/workflow-run.js";
import { flowAgent, follow, scratch, serve, withEnv } from "./support.mjs";

const FAUX_DECISIONS = new URL("../scripts/dwf-smoke/faux-decisions.mjs", import.meta.url).pathname;
/** A fake's key: a stand-in it never checks, held in a name so no key literal sits beside a key variable. */
const STAND_IN = "faux-test-placeholder";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Long enough for the runner to hand a command row to the run's claim at a 30 ms command poll, on a loaded machine. */
const DELIVERED_MS = 1_500;
const NOTE = 'label "toString" and branch "constructor" are reserved names, and a label holds "/", which a run names a child workflow\'s steps with; rename them on your next save';

/** The document, with `names` for its node labelled toString, its route's constructor branch and its second judge's
 *  label, which holds "/" (a name only, never a key, and no child's step's): a code node writes the
 *  branch to take under its label, a route by value reads it there and takes that branch, whose judge (held while the
 *  hold file stands) reads it too; a second route reads "constructor", which nothing wrote, and takes its otherwise. A
 *  second judge follows, where a pause taken during the first lands (a pause holds what a run sends, never a code node). */
const kinds = ({ label = "toString", branch = "constructor", again = "again/check" } = {}) => ({
  v: 2, name: "kinds",
  schemas: {
    In: { type: "object", required: ["pick", "doc"], properties: { pick: { type: "string" }, doc: { type: "string" } } },
    Verdict: { type: "object", additionalProperties: false, required: ["valid"], properties: { valid: { type: "boolean", description: "Does `text` name a document?" } } },
    Out: { type: "object", required: ["went"], properties: { went: { type: "string" } } },
  },
  input: { schemaId: "In" },
  output: { schemaId: "Out", path: "result" },
  root: {
    node: "chain",
    steps: [
      { node: "code", label, code: "(s) => s.pick" },
      { node: "route", label: "by kind", valuePath: label, as: "went", branches: {
        [branch]: { body: { node: "judge", label: "check", state: { text: "{doc}", kind: `{${label}}` }, out: "Verdict", as: "verdict" } },
        other: { body: { node: "code", label: "skip", code: "(s) => ({ verdict: null })" } },
      } },
      { node: "route", label: "unwritten", valuePath: "constructor", otherwise: "missing", as: "unwritten", branches: {
        missing: { body: { node: "code", label: "none", code: "(s) => ({ gone: true })" } },
        present: { body: { node: "code", label: "some", code: "(s) => ({ gone: false })" } },
      } },
      { node: "judge", label: again, state: { text: "{doc}", kind: `{${label}}` }, out: "Verdict", as: "again" },
      { node: "code", label: "result", code: `(s) => ({ result: { went: s.went.taken, read: s[${JSON.stringify(label)}], judged: s.verdict !== null, unwritten: s.unwritten, gone: s.gone } })` },
    ],
  },
});

/** The fields a refused save names under definition.workflow, as [field, code, what it says to rename]. */
const refusal = (answer) => (answer.body?.error?.fields ?? []).filter((f) => f.field.startsWith("definition.workflow")).map((f) => [f.field, f.code,
  /is a reserved name, one an object's prototype has; rename it$/.test(f.message) ? "reserved" : /holds "\/", which a run names a child workflow's steps with \(<child>\/<step>\); rename it$/.test(f.message) ? "slash" : f.message]);
const REFUSED = [["definition.workflow/root/steps/0", "NODE_FIELD_INVALID", "reserved"], ["definition.workflow/root/steps/1", "NODE_FIELD_INVALID", "reserved"], ["definition.workflow/root/steps/3", "NODE_FIELD_INVALID", "slash"]];
/** Names a save takes. */
const TAKEN = { label: "pickKind", branch: "builder", again: "again" };

test("a save refuses a reserved name on create and on edit, at each node that has one, saying to rename it", async (t) => {
  const { api } = await serve(t);
  const made = await api("POST", "/agents", flowAgent("kinds", kinds()));
  assert.equal(made.status, 422, JSON.stringify(made.body));
  assert.deepEqual(refusal(made), REFUSED, JSON.stringify(made.body));
  assert.equal((await api("GET", "/agents/kinds")).status, 404, "nothing was made");
  const slashOnly = await api("POST", "/agents", flowAgent("kinds", kinds({ ...TAKEN, again: "again/check" })));
  assert.equal(slashOnly.status, 422, JSON.stringify(slashOnly.body));
  assert.deepEqual(refusal(slashOnly), [["definition.workflow/root/steps/3", "NODE_FIELD_INVALID", "slash"]], JSON.stringify(slashOnly.body));
  assert.equal((await api("POST", "/agents", flowAgent("kinds", kinds(TAKEN)))).status, 201);
  const edited = await api("PUT", "/agents/kinds/definition", flowAgent("kinds", kinds()));
  assert.equal(edited.status, 422, JSON.stringify(edited.body));
  assert.deepEqual(refusal(edited), REFUSED, JSON.stringify(edited.body));
  const validated = await api("POST", "/workflows/validate", { workflow: kinds() });
  assert.deepEqual(validated.body.issues.map((i) => [i.path, i.code]), [["/root/steps/0", "NODE_FIELD_INVALID"], ["/root/steps/1", "NODE_FIELD_INVALID"], ["/root/steps/3", "NODE_FIELD_INVALID"]], "validate answers what a save refuses");
});

test("a document stored with reserved names starts, pauses and resumes: the constructor branch is taken, the toString key read, an unwritten constructor unset, and the run carries one warning", { timeout: 240_000 }, async (t) => {
  const dir = await scratch(t);
  const hold = join(dir, "hold");
  await writeFile(hold, "");
  withEnv(t, { TYPESAFE_API_KEY: STAND_IN, AGENTRUN_SMOKE_DECISION_HOLD: hold, AGENTRUN_SMOKE_DECISION_MS: "50" }, ["PARALLEL_API_KEY", "OPENROUTER_API_KEY"]);
  t.after(() => rm(hold, { force: true }));
  // The runner reads its runs' command rows every 30 ms (runner-wf-pause's timing), so a pause is in the claim's hands
  // well within DELIVERED_MS.
  const { api, store } = await serve(t, { fauxJev: FAUX_DECISIONS, runnerTiming: { commandPollMs: 30 } });
  // Saved with names a save takes, then the revision a save before reserved names were refused would have kept: written to
  // the store as it stands, and made current.
  const made = await api("POST", "/agents", flowAgent("kinds", kinds(TAKEN)));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const agent = await store.agents.get("kinds");
  const saved = await store.agents.revision(agent.currentRevision);
  await store.agents.addRevision({ agentId: "kinds", id: "stored-with-reserved-names", kind: saved.kind, body: { ...saved.body, workflow: kinds() } });
  await store.agents.setCurrent("kinds", "stored-with-reserved-names");

  const started = await api("POST", "/agents/kinds/runs", { input: { pick: "constructor", doc: "FAUX_HOLD FAUX_YES a certificate" } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const id = started.body.run_id;
  const timeline = async () => (await api("GET", `/runs/${id}/timeline`)).body;
  const notes = (page) => (page.rows ?? []).filter((row) => /reserved name/.test(String(row.summary ?? ""))).map((row) => [row.kind ?? row.type, row.summary]);

  // The constructor branch's judge is in flight, held: the run went to the user's branch, not Object's function.
  for (const end = Date.now() + 60_000; ; ) {
    const page = await timeline();
    if ((page.in_flight ?? []).length >= 1) break;
    const run = (await api("GET", `/runs/${id}`)).body;
    assert.ok(!["completed", "failed", "stopped", "escalated"].includes(run.status), `the run ended before its judge was held: ${JSON.stringify({ status: run.status, summary: run.summary, error: run.error })}`);
    assert.ok(Date.now() < end, `the judge is in flight within a minute: ${JSON.stringify(page.in_flight)}`);
    await sleep(100);
  }
  assert.deepEqual(notes(await timeline()), [["phase", NOTE]], "the start wrote its one warning");

  // Paused while the judge is held: the pause is handed to the engine before the judge answers, so it lands at the step
  // after it, and the resume's claim goes on from there.
  assert.equal((await api("POST", `/runs/${id}/pause`)).status, 200);
  await sleep(DELIVERED_MS);
  assert.equal((await api("GET", `/runs/${id}`)).body.status, "working", "the run is working while its judge is held");
  await rm(hold);
  for (const end = Date.now() + 120_000; ; ) {
    const status = (await api("GET", `/runs/${id}`)).body.status;
    if (status === "paused") break;
    assert.ok(!["completed", "failed", "stopped", "escalated"].includes(status) && Date.now() < end, `the run parks paused: ${status}`);
    await sleep(100);
  }
  assert.equal((await api("POST", `/runs/${id}/resume`)).status, 200);
  await follow(api, id, ["completed", "failed", "stopped", "escalated"], { deadlineMs: 120_000 });
  const run = (await api("GET", `/runs/${id}`)).body;
  assert.equal(run.status, "completed", JSON.stringify({ status: run.status, summary: run.summary ?? null, error: run.error ?? null }));
  assert.deepEqual(run.result.output, {
    went: "constructor", read: "constructor", judged: true,
    unwritten: { value: null, taken: "missing", fallback: true }, gone: true,
  });
  assert.deepEqual(notes(await timeline()), [["phase", NOTE]], "the resume found the warning on the run and wrote no second one");
});

test("the run's warning says each reserved name once and counts the labels holding \"/\", naming none of them", async () => {
  assert.equal(await reservedNamesNote(kinds(TAKEN)), undefined);
  assert.equal(await reservedNamesNote(kinds({ ...TAKEN, again: "again/check" })), 'a label holds "/", which a run names a child workflow\'s steps with; rename it on your next save');
  const twice = kinds({ ...TAKEN, again: "again/check" });
  twice.root.steps[2].branches.missing.body.label = "none/left";
  assert.equal(await reservedNamesNote(twice), '2 labels hold "/", which a run names a child workflow\'s steps with; rename them on your next save');
  assert.equal(await reservedNamesNote(kinds({ again: "again" })), 'label "toString" and branch "constructor" are reserved names; rename them on your next save');
  assert.equal(await reservedNamesNote(kinds()), NOTE);
});
