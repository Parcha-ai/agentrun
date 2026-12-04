// POST /runs/{id}/pause and /resume under an Idempotency-Key (GRE-5071): a retry answers as the first request did and
// writes no second command. Without it, a resume retried after a newer pause would undo that pause (and a pause retried
// after a newer resume would undo that resume). No runner here: the run waits unclaimed, so its commands stay as written.
import assert from "node:assert/strict";
import { test } from "node:test";
import { flowAgent, serve } from "./support.mjs";

test("a pause or resume retried under its Idempotency-Key answers as the first did and writes no second command, so it never undoes a newer one", async (t) => {
  const { api, store } = await serve(t, { runner: false });
  assert.equal((await api("POST", "/agents", flowAgent("flow"))).status, 201);
  const started = await api("POST", "/agents/flow/runs", { input: { question: "two plus two?" } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const id = started.body.run_id;
  const kinds = async () => (await store.commands(id, 0)).map((command) => command.kind);
  const keyed = (path, key) => api("POST", path, undefined, { "idempotency-key": key });

  assert.equal((await keyed(`/runs/${id}/pause`, "pause-1")).body.paused, true);
  const first = await keyed(`/runs/${id}/resume`, "resume-1");
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.paused, false);
  assert.equal(first.headers.get("idempotent-replayed"), null, "the first answer is no replay");
  // A newer pause lands; then the first resume's retry, its answer lost, comes with its key.
  assert.equal((await keyed(`/runs/${id}/pause`, "pause-2")).body.paused, true);
  const retry = await keyed(`/runs/${id}/resume`, "resume-1");
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.headers.get("idempotent-replayed"), "true", "the first answer, replayed");
  assert.deepEqual(retry.body, first.body);
  assert.deepEqual(await kinds(), ["pause", "resume", "pause"], "the retry wrote nothing: the newer pause is still the last word");

  // The same for a pause retried after a newer resume.
  assert.equal((await keyed(`/runs/${id}/resume`, "resume-2")).body.paused, false);
  const again = await keyed(`/runs/${id}/pause`, "pause-2");
  assert.equal(again.headers.get("idempotent-replayed"), "true");
  assert.deepEqual(await kinds(), ["pause", "resume", "pause", "resume"], "the retried pause wrote nothing");

  // One key is one request: the same key on the other route is its own (the path is part of the key's slot).
  assert.equal((await keyed(`/runs/${id}/pause`, "resume-1")).headers.get("idempotent-replayed"), null);
  // With no key, each request writes its command, as before.
  await api("POST", `/runs/${id}/resume`);
  await api("POST", `/runs/${id}/resume`);
  assert.deepEqual((await kinds()).slice(-3), ["pause", "resume", "resume"]);
});

test("the pause and resume routes declare the Idempotency-Key parameter", async (t) => {
  const { api } = await serve(t, { runner: false });
  const doc = (await api("GET", "/openapi.json")).body;
  for (const path of ["/runs/{run_id}/pause", "/runs/{run_id}/resume"]) {
    const names = doc.paths[path].post.parameters.map((p) => p.$ref ?? p.name);
    assert.ok(names.some((name) => /IdempotencyKey$/.test(name)), `${path}: ${JSON.stringify(names)}`);
  }
});
