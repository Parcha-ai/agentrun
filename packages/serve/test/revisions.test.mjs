// Edits are revisions: each definition an agent had is kept, a run pins one, and every run of every agent is listed.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { commitAgent, createAgent } from "../dist/agents-store.js";
import { checkDefinitionBody } from "../dist/validate.js";
import { agent, answerFlow, flowAgent, follow, serve, startRun, storeRun } from "./support.mjs";
import { schemaProblems } from "./schema-support.mjs";
import { storeOn } from "./store-helpers.mjs";

test("PUT definition commits a new revision whose parent is the current one and makes it current; skills carry over", async (t) => {
  const { api } = await serve(t);
  const created = (await api("POST", "/agents", { ...agent("editor", { skills: ["cite"] }), skills: { "cite/SKILL.md": "# Cite\n" } })).body;
  const put = await api("PUT", "/agents/editor/definition", { definition: { name: "editor", instructions: "Answer briefly.", skills: ["cite"], tools: ["read"] }, note: "shorter answers" });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  assert.notEqual(put.body.revision, created.revision);
  assert.equal(put.headers.get("etag"), `"${put.body.revision}"`);
  assert.deepEqual(put.body.definition, { id: "editor", version: 2, name: "editor", instructions: "Answer briefly.", harness: "pi", skills: ["cite"], tools: ["read"], approvals: "ask" });
  assert.deepEqual(put.body.skills.map((s) => s.path), ["cite/SKILL.md"], "the current revision's skill files carry over");
  assert.equal(put.body.revisions, 2);
  const list = (await api("GET", "/agents/editor/revisions")).body;
  assert.deepEqual(list.revisions.map((r) => [r.revision, r.version, r.parent, r.current, r.kind]), [
    [put.body.revision, 2, created.revision, true, "agentic"],
    [created.revision, 1, null, false, "agentic"],
  ]);
  assert.equal(list.revisions[0].note, "shorter answers");
  assert.equal(list.revisions[1].definition.instructions, "Answer.");
  assert.equal(list.next_cursor, null);
  assert.equal((await api("GET", "/agents/editor/revisions?limit=1")).body.revisions.length, 1);
  assert.equal((await api("GET", "/agents/nobody/revisions")).status, 404);
});

test("a PUT of the revision the agent already has writes nothing, so a PUT sent twice makes one revision", async (t) => {
  const { api } = await serve(t);
  await api("POST", "/agents", { ...agent("twice", { skills: ["cite"] }), skills: { "cite/SKILL.md": "# Cite\n" } });
  const edit = { definition: { instructions: "Answer briefly.", skills: ["cite"], tools: ["read"], version: 2 } };
  const first = await api("PUT", "/agents/twice/definition", edit);
  const again = await api("PUT", "/agents/twice/definition", edit);
  assert.deepEqual([first.status, again.status], [200, 200], JSON.stringify(again.body));
  assert.equal(again.body.revision, first.body.revision);
  assert.deepEqual([again.body.revisions, again.body.definition.version], [2, 2]);
  const same = await api("PUT", "/agents/twice/definition", { definition: { instructions: "Answer briefly.", tools: ["read"] }, skills: { "cite/SKILL.md": "# Cite\n" } });
  assert.equal(same.body.revision, first.body.revision, "the same skill text is the same revision");
  assert.equal((await api("GET", "/agents/twice/revisions")).body.revisions.length, 2);
});

test("PUT definition: If-Match must name the current revision, a name it does not keep is refused, and a workflow edit is checked", async (t) => {
  const { api } = await serve(t);
  const created = (await api("POST", "/agents", agent("guarded"))).body;
  const stale = await api("PUT", "/agents/guarded/definition", { definition: { instructions: "x" } }, { "if-match": '"not-it"' });
  assert.equal(stale.status, 412);
  assert.equal(stale.body.error.code, "precondition_failed");
  const renamed = await api("PUT", "/agents/guarded/definition", { definition: { name: "other", instructions: "x" } });
  assert.deepEqual(renamed.body.error.fields.map((f) => [f.field, f.reason]), [["definition.name", "not_allowed"]]);
  const wrongId = await api("PUT", "/agents/guarded/definition", { definition: { id: "else", instructions: "x" } });
  assert.deepEqual(wrongId.body.error.fields.map((f) => [f.field, f.reason]), [["definition.id", "not_an_option"]]);
  const broken = await api("PUT", "/agents/guarded/definition", { definition: { workflow: { v: 2, name: "bad" } } });
  assert.equal(broken.status, 422);
  assert.equal(broken.body.error.fields[0].field, "definition.workflow");
  const ok = await api("PUT", "/agents/guarded/definition", { definition: { workflow: answerFlow() } }, { "if-match": created.home_etag });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.kind, "workflow");
  assert.deepEqual(ok.body.definition, { id: "guarded", version: 2, name: "guarded", workflow: answerFlow(), harness: "pi", skills: [], tools: [], approvals: "ask" });
  assert.equal((await api("PUT", "/agents/nobody/definition", { definition: { instructions: "x" } })).status, 404);
});

test("PUT definition takes the contract's body too: the definition itself, with If-Match required and a version past the current one", async (t) => {
  const { api } = await serve(t);
  const created = (await api("POST", "/agents", agent("contract"))).body;
  const body = { id: "contract", version: 2, name: "contract", instructions: "Answer briefly.", skills: [], tools: ["read"] };
  const revisions = async () => (await api("GET", "/agents/contract/revisions")).body.revisions.length;
  const unmatched = await api("PUT", "/agents/contract/definition", body);
  assert.deepEqual([unmatched.status, unmatched.body.error?.code], [412, "precondition_failed"], "the contract's form needs If-Match");
  assert.equal(await revisions(), 1, "and nothing is written without it");
  const edited = await api("PUT", "/agents/contract/definition", body, { "if-match": created.home_etag });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.deepEqual([edited.body.definition.version, edited.body.definition.instructions, edited.body.definition.tools], [2, "Answer briefly.", ["read"]]);
  const etag = edited.headers.get("etag");
  const again = await api("PUT", "/agents/contract/definition", body, { "if-match": etag });
  assert.deepEqual([again.status, again.body.error?.fields?.map((f) => f.field)], [422, ["definition.version"]], "the same definition at the current version is not past it");
  const stale = await api("PUT", "/agents/contract/definition", { ...body, instructions: "Again." }, { "if-match": etag });
  assert.deepEqual([stale.status, stale.body.error?.fields?.map((f) => f.field)], [422, ["definition.version"]], "a version not past the current one");
  const unversioned = await api("PUT", "/agents/contract/definition", (({ version, ...rest }) => rest)({ ...body, instructions: "Again." }), { "if-match": etag });
  assert.deepEqual([unversioned.status, unversioned.body.error?.fields?.map((f) => f.field)], [422, ["definition.version"]], "the contract requires a version");
  const elsewhere = await api("PUT", "/agents/contract/definition", { ...body, id: "else", version: 3 }, { "if-match": etag });
  assert.deepEqual([elsewhere.status, elsewhere.body.error?.fields?.map((f) => f.field)], [422, ["definition.id"]]);
  assert.equal(await revisions(), 2, "only the one edit was written");
  // Any version past the current one, as the contract allows: the same definition saved again is a new revision, and
  // a version further on is taken, the revision numbered as this server numbers them (the next).
  const resaved = await api("PUT", "/agents/contract/definition", { ...body, version: 3 }, { "if-match": etag });
  assert.equal(resaved.status, 200, JSON.stringify(resaved.body));
  assert.deepEqual([resaved.body.definition.version, await revisions()], [3, 3], "the same definition at a later version is written");
  const jumped = await api("PUT", "/agents/contract/definition", { ...body, version: 9, instructions: "Further on." }, { "if-match": resaved.headers.get("etag") });
  assert.equal(jumped.status, 200, JSON.stringify(jumped.body));
  assert.deepEqual([jumped.body.definition.version, jumped.body.definition.instructions, await revisions()], [4, "Further on.", 4], "a version further on is taken, numbered as the next");
});

test("POST current makes an earlier revision current again; a revision of another agent is refused", async (t) => {
  const { api } = await serve(t);
  const first = (await api("POST", "/agents", agent("back"))).body;
  const second = (await api("PUT", "/agents/back/definition", { definition: { instructions: "Second." } })).body;
  const other = (await api("POST", "/agents", agent("other"))).body;
  const moved = await api("POST", "/agents/back/current", { revision: first.revision });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.deepEqual([moved.body.revision, moved.body.definition.version, moved.body.definition.instructions], [first.revision, 1, "Answer."]);
  assert.equal(moved.headers.get("etag"), `"${first.revision}"`);
  const third = (await api("PUT", "/agents/back/definition", { definition: { instructions: "Third." } })).body;
  const revisions = (await api("GET", "/agents/back/revisions")).body.revisions;
  assert.deepEqual(revisions.map((r) => [r.version, r.parent]), [[3, first.revision], [2, first.revision], [1, null]], "an edit's parent is the revision current when it was made");
  assert.equal(third.definition.version, 3);
  const foreign = await api("POST", "/agents/back/current", { revision: other.revision });
  assert.equal(foreign.status, 422);
  assert.deepEqual(foreign.body.error.fields.map((f) => f.field), ["revision"]);
  assert.equal((await api("POST", "/agents/back/current", {})).status, 422);
  assert.equal((await api("POST", "/agents/back/current", { revision: second.revision, extra: 1 })).status, 422);
});

test("a run pins its revision: the current one by default, or the one named; the store's row says which", async (t) => {
  const { api, data } = await serve(t);
  const first = (await api("POST", "/agents", agent("pinned"))).body;
  await api("PUT", "/agents/pinned/definition", { definition: { instructions: "Answer with care." } });
  const current = await api("POST", "/agents/pinned/runs", { input: { content: "What is six times seven?" } });
  const older = await api("POST", "/agents/pinned/runs", { input: { content: "What is six times seven?" }, revision: first.revision });
  assert.equal(older.status, 202, JSON.stringify(older.body));
  assert.deepEqual([current.body.agent_version, older.body.agent_version, older.body.revision], [2, 1, first.revision]);
  await follow(api, current.body.run_id, ["completed"]);
  await follow(api, older.body.run_id, ["completed"]);
  assert.equal(storeRun(data, older.body.run_id).revision, first.revision);
  assert.notEqual(storeRun(data, current.body.run_id).revision, first.revision);
  const unknown = await api("POST", "/agents/pinned/runs", { input: { content: "x" }, revision: "f".repeat(64) });
  assert.equal(unknown.status, 422);
  assert.deepEqual(unknown.body.error.fields.map((f) => f.field), ["revision"]);
  const byRevision = (await api("GET", `/runs?revision=${first.revision}`)).body.runs;
  assert.deepEqual(byRevision.map((r) => r.run_id), [older.body.run_id]);
});

test("GET /runs lists every agent's runs newest first, filtered by agent, revision and status, a page at a time", async (t) => {
  const { api } = await serve(t);
  const a = await startRun(api, "one", "What is six times seven?");
  const b = await startRun(api, "two", "Fail now.");
  await follow(api, a.run_id, ["completed"]);
  await follow(api, b.run_id, ["failed"]);
  const c = (await api("POST", "/agents/one/runs", { input: { content: "What is six times seven?" } })).body;
  await follow(api, c.run_id, ["completed"]);
  const all = (await api("GET", "/runs")).body;
  assert.deepEqual(all.runs.map((r) => r.run_id), [c.run_id, b.run_id, a.run_id]);
  assert.deepEqual(Object.keys(all.runs[0]).sort(), ["agent_id", "agent_name", "agent_version", "archived_at", "budget_refused_calls", "console_url", "cost", "created_at", "ended_at", "error", "imported_from", "kind", "labels", "learning", "path", "pending", "review", "revision", "run_id", "sha", "state", "status", "stopped_for", "title", "trigger", "workflow"]);
  assert.deepEqual(all.runs.map((r) => r.review), [null, null, null], "no run here escalated, so none waits for review");
  assert.deepEqual((await api("GET", "/runs?agent=one")).body.runs.map((r) => r.run_id), [c.run_id, a.run_id]);
  assert.deepEqual((await api("GET", "/runs?status=failed")).body.runs.map((r) => [r.run_id, r.agent_id, r.error.code]), [[b.run_id, "two", "run_failed"]], "a failed run keeps its own error");
  assert.deepEqual((await api("GET", "/runs?status=completed")).body.runs.map((r) => [r.run_id, r.status]), [[c.run_id, "completed"], [a.run_id, "completed"]], "an ended run is filtered on its row's status");
  assert.deepEqual((await api("GET", "/runs?status=working")).body.runs, [], "no ended run reads working");
  assert.equal(all.runs[0].error, null);
  const page = (await api("GET", "/runs?limit=2")).body;
  assert.deepEqual(page.runs.map((r) => r.run_id), [c.run_id, b.run_id]);
  assert.deepEqual((await api("GET", `/runs?limit=2&cursor=${page.next_cursor}`)).body, { runs: [all.runs[2]], next_cursor: null });
  assert.equal((await api("GET", "/runs?status=done")).status, 400);
  assert.equal((await api("GET", "/runs?limit=101")).status, 400);
  assert.deepEqual((await api("GET", "/runs?agent=nobody")).body, { runs: [], next_cursor: null });
});

test("a settled run's status is its row's, the status its view reads; a run still going has none from its row", async () => {
  const { settledStatusOf } = await import("../dist/store-view.js");
  assert.deepEqual(["completed", "escalated", "failed", "stopped", "running"].map(settledStatusOf), ["completed", "completed", "failed", "cancelled", undefined]);
});

test("a workflow agent: its definition carries the workflow, its kind is workflow, and its runs are listed with the kind", async (t) => {
  const { api } = await serve(t);
  const created = await api("POST", "/agents", flowAgent("flow"));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.deepEqual([created.body.kind, created.body.definition.workflow.name], ["workflow", "answer"]);
  const started = await api("POST", "/agents/flow/runs", { input: { question: "What is six times seven?" } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  assert.deepEqual((await api("GET", "/runs?agent=flow")).body.runs.map((r) => [r.run_id, r.kind]), [[started.body.run_id, "workflow"]]);
  assert.equal((await api("POST", "/agents", flowAgent("bad", { v: 2, name: "bad" }))).body.error.fields[0].field, "definition.workflow");
  assert.equal((await api("GET", "/agents/bad")).status, 404, "a refused workflow makes no agent");
});

test("two PUTs that read the same ETag race: the store compares If-Match inside the commit, so exactly one lands and the other is 412", async (t) => {
  const { api, port, token } = await serve(t);
  const { request } = await import("node:http");
  /** A PUT whose headers go first, so the server reads the agent and checks If-Match; its body follows on `send()`. */
  const held = (path, etag, body) => {
    const text = JSON.stringify(body);
    const req = request({ host: "127.0.0.1", port, method: "PUT", path: `/v2${path}`, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "content-length": Buffer.byteLength(text), "if-match": etag } });
    const answer = new Promise((resolve, reject) => {
      req.once("response", (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk)).on("end", () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
      });
      req.once("error", reject);
    });
    req.flushHeaders();
    return { send: () => req.end(text), answer };
  };
  for (let i = 0; i < 3; i++) {
    const created = (await api("POST", "/agents", agent(`raced-${i}`))).body;
    const puts = ["One.", "Two."].map((instructions) => held(`/agents/raced-${i}/definition`, created.home_etag, { definition: { instructions } }));
    await new Promise((resolve) => setTimeout(resolve, 200));
    for (const put of puts) put.send();
    const answers = await Promise.all(puts.map((put) => put.answer));
    assert.deepEqual(answers.map((a) => a.status).sort(), [200, 412], JSON.stringify(answers.map((a) => a.body)));
    assert.equal(answers.find((a) => a.status === 412).body.error.code, "precondition_failed");
    const revisions = (await api("GET", `/agents/raced-${i}/revisions`)).body.revisions;
    assert.deepEqual(revisions.map((r) => r.parent), [created.revision, null], "one edit landed, on the revision both read");
  }
});

/** JSON with every object's keys sorted, as the agent store hashes a revision. */

test("the switch: kept on a revision when a definition sets it, true or false, and carried over by an edit that leaves it out; absent, no default is echoed, and a workflow keeps none", async (t) => {
  const { api } = await serve(t);
  const made = (await api("POST", "/agents", agent("plain"))).body;
  assert.equal("learning" in made.definition, false, "absent: no default is echoed");
  for (const learning of [true, false]) {
    const id = `set-${learning}`;
    const created = (await api("POST", "/agents", agent(id, { learning }))).body;
    assert.equal(created.definition.learning, learning);
    const edited = await api("PUT", `/agents/${id}/definition`, { definition: { name: id, instructions: "Answer briefly." } });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.equal(edited.body.definition.learning, learning, "an edit that leaves it out keeps it");
  }
  const wrong = await api("POST", "/agents", agent("wrong", { learning: "yes" }));
  assert.deepEqual(wrong.body.error.fields.map((f) => [f.field, f.reason]), [["definition.learning", "wrong_type"]]);
  const flow = await api("POST", "/agents", flowAgent("flow", undefined, { learning: true }));
  assert.deepEqual(flow.body.error.fields.map((f) => [f.field, f.reason]), [["definition.learning", "not_allowed"]]);
});

test("learning as an object is on with the loop's numbers set (compile_after, agree_min, alone_min), kept in one order; a bad number or key is a 422 naming the field", async (t) => {
  const { api } = await serve(t);
  const created = await api("POST", "/agents", agent("loop", { learning: { alone_min: 0.5, compile_after: 5, agree_min: 0.9 } }));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.deepEqual(Object.entries(created.body.definition.learning), [["compile_after", 5], ["agree_min", 0.9], ["alone_min", 0.5]]);
  const some = (await api("POST", "/agents", agent("some", { learning: { compile_after: 1 } }))).body;
  assert.deepEqual(some.definition.learning, { compile_after: 1 }, "a number left out stays out: its default stands in at the run");
  assert.deepEqual((await api("POST", "/agents", agent("none", { learning: {} }))).body.definition.learning, {}, "an empty object is on with every default");
  for (const learning of [{ compile_after: 0 }, { compile_after: 2.5 }, { compile_after: 201 }, { compile_after: "5" }, { agree_min: 1.1 }, { agree_min: -0.1 }, { alone_min: "0.7" }, { alone_min: null }, { notes: true }, [], null]) {
    const wrong = await api("POST", "/agents", agent(`wrong-${Math.random().toString(36).slice(2, 8)}`, { learning }));
    assert.equal(wrong.status, 422, JSON.stringify(learning));
    assert.deepEqual(wrong.body.error.fields.map((f) => [f.field, f.reason]), [["definition.learning", "wrong_type"]], JSON.stringify(learning));
  }
});

test("learning's audit numbers (audit_every, audit_every_later, audit_later_after, hold_window, hold_disagree, stop_window) are kept in the loop's order after its own; a bad one is a 422 naming the field", async (t) => {
  const { api } = await serve(t);
  const learning = { stop_window: 50, hold_disagree: 2, hold_window: 5, audit_later_after: 30, audit_every_later: 40, audit_every: 5, compile_after: 5 };
  const created = await api("POST", "/agents", agent("audit", { learning }));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.deepEqual(Object.keys(created.body.definition.learning), ["compile_after", "audit_every", "audit_every_later", "audit_later_after", "hold_window", "hold_disagree", "stop_window"]);
  assert.deepEqual(created.body.definition.learning, learning);
  // Each wrong value and the field its message names: hold_disagree over hold_window (set or its default 10) names
  // hold_disagree.
  for (const [wrong, field] of [[{ audit_every: 0 }, "audit_every"], [{ audit_every: 1.5 }, "audit_every"], [{ audit_every_later: "20" }, "audit_every_later"], [{ audit_later_after: -1 }, "audit_later_after"], [{ hold_window: 0 }, "hold_window"], [{ hold_disagree: 0 }, "hold_disagree"], [{ hold_disagree: 4, hold_window: 3 }, "hold_disagree"], [{ hold_disagree: 11 }, "hold_disagree"], [{ stop_window: 0 }, "stop_window"], [{ stop_window: null }, "stop_window"]]) {
    const refused = await api("POST", "/agents", agent(`wrong-${Math.random().toString(36).slice(2, 8)}`, { learning: wrong }));
    assert.equal(refused.status, 422, JSON.stringify(wrong));
    assert.deepEqual(refused.body.error.fields.map((f) => [f.field, f.reason]), [["definition.learning", "wrong_type"]], JSON.stringify(wrong));
    assert.match(refused.body.error.fields[0].message, new RegExp(`definition\\.learning\\.${field}\\b`), JSON.stringify(refused.body.error));
  }
});

test("an edit that leaves the switch out, checked while another edit turns learning on, lands on that edit and keeps learning on", async (t) => {
  const { store } = await storeOn(t);
  const edit = (definition) => checkDefinitionBody({ definition: { name: "x", ...definition } }, { creating: false });
  const read = await createAgent(store, checkDefinitionBody(agent("x")));
  assert.equal(read.revision.body.learning, undefined);
  // B leaves the switch out and reads the agent before A; its checks hold until A, which turns learning on, has landed.
  let started, release;
  const running = new Promise((resolve) => (started = resolve));
  const held = new Promise((resolve) => (release = resolve));
  const b = commitAgent(store, read, edit({ instructions: "Answer briefly." }), { check: () => (started(), held) });
  await running;
  const a = await commitAgent(store, read, edit({ instructions: "Answer.", learning: true }));
  assert.equal(a.revision.body.learning, true);
  release();
  const landed = await b;
  assert.deepEqual([landed.revision.parent, landed.version, landed.revision.body.instructions], [a.revision.id, 3, "Answer briefly."], "B landed on A, no If-Match");
  assert.equal(landed.revision.body.learning, true, "B keeps the switch of the revision it landed on, not the one it first read");
});

test("run lists explain the agent and revision filters", async (t) => {
  const { api } = await serve(t, { runner: false });
  const first = await startRun(api, "one", "First");
  await startRun(api, "two", "Second");
  const { revision } = (await api("GET", "/agents/one")).body;
  assert.ok(revision);

  await t.test("agent selects only that agent's run", async () => {
    const { status, body } = await api("GET", "/runs?agent=one");
    assert.equal(status, 200);
    assert.deepEqual(body.runs.map((run) => run.run_id), [first.run_id]);
  });

  for (const [filter, value] of [["agent", "one"], ["revision", revision]]) {
    for (const path of ["/runs?", "/runs?scope=active&", "/agents/one/runs?"]) {
      await t.test(`${path}${filter}_id returns 400 with filter guidance`, async () => {
        const { status, body } = await api("GET", `${path}${filter}_id=${encodeURIComponent(value)}`);
        assert.equal(status, 400, `received ${status} with ${body.runs?.length} runs`);
        assert.equal(body.error.code, "bad_request");
        const guidance = path.startsWith("/agents/") ? (filter === "agent" ? /agent in the path/ : /cannot filter by revision/) : new RegExp(`use ${filter}\\b`);
        assert.match(body.error.message, guidance);
      });
    }
  }
});
