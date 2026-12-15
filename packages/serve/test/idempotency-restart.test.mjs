// Idempotency across a restart (ported from recovery.test.mjs, deleted at the cutover; its run processes and serve.json are
// gone, the rule is the store's now): a create retried under its key after the server went down before it saved the key's
// answer finds the run its first request made (store.runOfOrigin, written in the run's own insert), answers it marked as
// replayed, and refuses another body under the key; one run, never two. A key whose answer was saved replays it after a
// restart too.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { agent, client, follow, scratch, serve } from "./support.mjs";

test("a run create retried after a restart that came before its key's answer was saved answers the run it made: one run, marked replayed; another body under the key is idempotency_mismatch", { timeout: 120_000 }, async (t) => {
  const data = join(await scratch(t), "agents");
  const first = await serve(t, { data, runner: false });
  assert.equal((await first.api("POST", "/agents", agent("calc"))).status, 201);
  // A directory where the kept keys' file is written first: no save lands, so the restart finds what a kill between the
  // run's insert and the save leaves, a run in the store and no key on disk.
  const partial = join(data, ".idempotency.json.partial");
  await mkdir(partial);
  const body = { input: { content: "Answer soon." } };
  const key = { "idempotency-key": "create-1" };
  const created = await first.api("POST", "/agents/calc/runs", body, key);
  assert.equal(created.status, 202, JSON.stringify(created.body));
  const runId = created.body.run_id;
  await first.close();
  assert.equal(existsSync(join(data, ".idempotency.json")), false, "no key was saved");
  await rm(partial, { recursive: true });
  const next = await serve(t, { data, runner: false });
  const api = client(next.baseUrl, next.token);
  const retried = await api("POST", "/agents/calc/runs", body, key);
  assert.deepEqual([retried.status, retried.headers.get("idempotent-replayed"), retried.body.run_id], [202, "true", runId], JSON.stringify(retried.body));
  const other = await api("POST", "/agents/calc/runs", { input: { content: "Another." } }, key);
  assert.equal(other.body.error?.code, "idempotency_mismatch", JSON.stringify(other.body));
  assert.deepEqual((await api("GET", "/agents/calc/runs")).body.runs.map((run) => run.run_id), [runId], "one run");
});

test("an Idempotency-Key whose answer was saved replays it after a restart, marked, and another body under it is idempotency_mismatch", { timeout: 120_000 }, async (t) => {
  const data = join(await scratch(t), "agents");
  const first = await serve(t, { data, runner: false });
  const key = { "idempotency-key": "agent-1" };
  const made = await first.api("POST", "/agents", agent("kept"), key);
  assert.equal(made.status, 201, JSON.stringify(made.body));
  await first.close();
  const next = await serve(t, { data, runner: false });
  const api = client(next.baseUrl, next.token);
  const again = await api("POST", "/agents", agent("kept"), key);
  assert.deepEqual([again.status, again.headers.get("idempotent-replayed"), again.body.agent_id], [201, "true", made.body.agent_id]);
  assert.equal((await api("POST", "/agents", agent("other"), key)).body.error?.code, "idempotency_mismatch");
});

test("a steer committed before a lost reply survives a restart without its local replay file", async (t) => {
  const data = join(await scratch(t), "agents");
  const first = await serve(t, { data, runner: false });
  assert.equal((await first.api("POST", "/agents", agent("guide"))).status, 201);
  const run = await first.api("POST", "/agents/guide/runs", { input: { content: "Read." } });
  const id = run.body.run_id;
  const path = `/runs/${id}/messages`;
  const body = { content: "Use the latest quarter.", expect_mode: "steer" };
  const key = { "idempotency-key": "steer-a" };
  // A malformed resolution must leave the key available for the corrected request.
  for (const invalid of [{ expect_mode: "steer" }, { ...body, said: "Words", learn: false }, { ...body, extra: true }]) {
    const refused = await first.api("POST", path, { ...invalid, resolve_only: true }, key);
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
  }
  const sent = await first.api("POST", path, body, key);
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  await first.close();
  if (existsSync(join(data, ".idempotency.json"))) assert.ok(!(await readFile(join(data, ".idempotency.json"), "utf8")).includes("steer-a"));
  await rm(join(data, ".idempotency.json"), { force: true });
  const second = await serve(t, { data, runner: false });
  const again = await second.api("POST", path, body, key);
  assert.deepEqual(again.body, sent.body);
  assert.deepEqual((await second.api("POST", path, { ...body, resolve_only: true }, key)).body, sent.body);
  assert.equal(again.headers.get("idempotent-replayed"), "true");
  const mismatch = await second.api("POST", path, { ...body, content: "Other." }, key);
  assert.equal(mismatch.body.error?.code, "idempotency_mismatch");
  assert.deepEqual((await second.store.commands(id, 0)).map(c => c.body.message_id), [sent.body.message_id]);
});

test("settling a missing steer fences an earlier request still between validation and the command", { timeout: 25_000 }, async (t) => {
  const writing = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const { api, store } = await serve(t, { runner: false, beforeSubmit: async () => {
    writing.resolve();
    await resume.promise;
  } });
  assert.equal((await api("POST", "/agents", agent("guide"))).status, 201);
  const run = await api("POST", "/agents/guide/runs", { input: { content: "Read." } });
  const id = run.body.run_id;
  const path = `/runs/${id}/messages`;
  const body = { content: "Use the latest quarter.", expect_mode: "steer" };
  const key = { "idempotency-key": "steer-fence" };
  const sending = api("POST", path, body, key);
  await writing.promise;
  const settled = await api("POST", path, { ...body, resolve_only: true }, key);
  resume.resolve();
  assert.equal(settled.status, 412, JSON.stringify(settled.body));
  assert.equal((await sending).status, 412);
  assert.equal((await api("POST", path, body, key)).status, 412);
  assert.deepEqual(await store.commands(id, 0), []);
});

for (const guardedFirst of [true, false]) {
  test(`a guarded steer and an ordinary message cannot share an in-flight key (guarded first: ${guardedFirst})`, { timeout: 25_000 }, async (t) => {
    const writing = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const { api, store } = await serve(t, { runner: false, beforeSubmit: async () => {
      writing.resolve();
      await resume.promise;
    } });
    assert.equal((await api("POST", "/agents", agent("guide"))).status, 201);
    const id = (await api("POST", "/agents/guide/runs", { input: { content: "Read." } })).body.run_id;
    const send = (guarded) => api("POST", `/runs/${id}/messages`, { content: "Use Q3.", ...(guarded ? { expect_mode: "steer" } : {}) }, { "idempotency-key": "shared" });
    const first = send(guardedFirst);
    await writing.promise;
    try {
      assert.equal((await send(!guardedFirst)).body.error?.code, "idempotency_mismatch");
    } finally {
      resume.resolve();
    }
    assert.equal((await first).status, 202);
    assert.equal((await store.commands(id, 0)).length, 1);
  });
}

test("a paid follow-up only reopens its completed turn, including after a lost reply and a later completion", { timeout: 90000 }, async (t) => {
  const data = join(await scratch(t), "agents");
  const first = await serve(t, { data });
  const { api } = first;
  assert.equal((await api("POST", "/agents", agent("continue"))).status, 201);
  const start = await api("POST", "/agents/continue/runs", { input: { content: "Say hello." } });
  const id = start.body.run_id;
  const path = `/runs/${id}`;
  const completed = async () => {
    await follow(api, id, ["completed"]);
    const view = await api("GET", path);
    assert.ok(view.body.completed_turn);
    return view.body.completed_turn;
  };
  const body = { content: "Say goodbye.", expect_mode: "follow_up", follow_up_after: await completed() };
  const send = (key, input = body) => api("POST", path + "/messages", input, { "idempotency-key": key });
  assert.equal((await send("paid", { ...body, expect_mode: "steer" })).status, 422);
  assert.equal((await send("blocked", { ...body, resolve_only: true })).status, 412);
  assert.equal((await send("blocked")).status, 412);
  const [one, two] = await Promise.all([send("paid"), send("paid")]);
  assert.equal(one.status, 202, JSON.stringify(one.body));
  assert.deepEqual(two.body, one.body);
  assert.equal(one.body.mode, "follow_up");
  assert.equal((await send("later")).status, 412);
  assert.notEqual(await completed(), body.follow_up_after);
  await first.close();
  await rm(join(data, ".idempotency.json"), { force: true });
  const next = await serve(t, { data, runner: false });
  const post = (key, input) => next.api("POST", path + "/messages", input, { "idempotency-key": key });
  assert.deepEqual((await post("paid", body)).body, one.body);
  assert.equal((await post("paid", { ...body, content: "Changed." })).status, 409);
  assert.equal((await post("late", body)).status, 412);
  assert.equal((await next.api("GET", path)).body.status, "completed");
});
