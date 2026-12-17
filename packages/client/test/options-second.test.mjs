// An operation that shipped taking (path parameters, options) before it had query parameters, as the document marks it
// (x-agentrun-options-second): a call written that way still passes its options, and the new call passes its parameters
// and then its options. DELETE /templates/{template} took `sha` after it shipped.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentRun, AgentRunUnreachable } from "../dist/index.js";
import { listener } from "./helpers.mjs";

const SHA = "a".repeat(64);

test("template.delete(id, options) still passes its options; template.delete(id, {sha}, options) sends ?sha= and its options", { timeout: 60_000 }, async (t) => {
  const held = [];
  const server = await listener(t, (req, res) => {
    if (req.url.startsWith("/v2/templates/slow")) return void held.push(res);
    return [204, {}, ""];
  });
  t.after(() => held.forEach((res) => res.destroy()));
  const client = new AgentRun({ baseUrl: server.base, apiKey: "test-key", maxRetries: 0 });

  // Options second: its 200 ms try timeout holds (the client's own is 60 s), and nothing of it is read as a query.
  const started = Date.now();
  await assert.rejects(client.template.delete("slow", { timeoutMs: 200 }), (error) => error instanceof AgentRunUnreachable && /\(timeout\)/.test(error.message));
  assert.ok(Date.now() - started < 10_000, "the timeout given second was used");
  const aborted = new AbortController();
  const pending = client.template.delete("slow", { signal: aborted.signal });
  // Aborted once the server holds it, so the request is on the wire first.
  while (held.length < 2) await new Promise((resolve) => setTimeout(resolve, 10));
  aborted.abort(new Error("stopped by the caller"));
  await assert.rejects(pending, /stopped by the caller/);

  await client.template.delete("upload:notes", { sha: SHA }, { timeoutMs: 5_000 });
  await client.template.delete("upload:notes");
  await client.template.delete("upload:notes", {});
  assert.deepEqual(server.requests.map((r) => `${r.method} ${r.url}`), [
    "DELETE /v2/templates/slow",
    "DELETE /v2/templates/slow",
    `DELETE /v2/templates/upload%3Anotes?sha=${SHA}`,
    "DELETE /v2/templates/upload%3Anotes",
    "DELETE /v2/templates/upload%3Anotes",
  ]);
});

test("runs.pause(id, options) and runs.resume(id, options) still pass their options; (id, {Idempotency-Key}, options) sends the key and its options", { timeout: 60_000 }, async (t) => {
  const held = [];
  const server = await listener(t, (req, res) => {
    if (req.url.startsWith("/v2/runs/slow/")) return void held.push(res);
    return [200, { "content-type": "application/json" }, JSON.stringify({ run_id: "r1", paused: req.url.endsWith("/pause"), status: "running" })];
  });
  t.after(() => held.forEach((res) => res.destroy()));
  const client = new AgentRun({ baseUrl: server.base, apiKey: "test-key", maxRetries: 0 });

  for (const [verb, call] of [["pause", (...args) => client.runs.pause(...args)], ["resume", (...args) => client.runs.resume(...args)]]) {
    const before = server.requests.length;
    // Options second, as shipped: the 200 ms timeout holds (the client's own is 60 s), and a signal aborts.
    const started = Date.now();
    await assert.rejects(call("slow", { timeoutMs: 200 }), (error) => error instanceof AgentRunUnreachable && /\(timeout\)/.test(error.message));
    assert.ok(Date.now() - started < 10_000, `${verb}: the timeout given second was used`);
    const aborted = new AbortController();
    const pending = call("slow", { signal: aborted.signal });
    while (held.length < 2 * (verb === "pause" ? 1 : 2)) await new Promise((resolve) => setTimeout(resolve, 10));
    aborted.abort(new Error("stopped by the caller"));
    await assert.rejects(pending, /stopped by the caller/);
    // The key second, the options third; the key alone; neither.
    assert.equal((await call("r1", { "Idempotency-Key": `${verb}-1` }, { timeoutMs: 5_000 })).run_id, "r1");
    await call("r1", { "Idempotency-Key": `${verb}-2` });
    await call("r1");
    const sent = server.requests.slice(before);
    assert.deepEqual(sent.map((r) => `${r.method} ${r.url} ${r.headers["idempotency-key"] ?? "-"}`), [
      `POST /v2/runs/slow/${verb} -`,
      `POST /v2/runs/slow/${verb} -`,
      `POST /v2/runs/r1/${verb} ${verb}-1`,
      `POST /v2/runs/r1/${verb} ${verb}-2`,
      `POST /v2/runs/r1/${verb} -`,
    ]);
  }
});

test("balance pause and resume carry their JSON body and the resume key", async t => {
  const server = await listener(t);
  const client = new AgentRun({ baseUrl: server.base, apiKey: "test-key", maxRetries: 0 });
  const stop = { expected_turn_id: "first", stop_id: "stop" };
  const resume = { expected_turn_id: "first", pause_id: "pause" };
  await client.runs.pause("r1", stop, undefined, undefined);
  await client.runs.resume("r1", resume, { "Idempotency-Key": "resume-once" }, undefined);
  assert.deepEqual(server.requests.map(r => JSON.parse(r.body)), [stop, resume]);
  assert.equal(server.requests[1].headers["idempotency-key"], "resume-once");
});

for (const action of ["pause", "resume"]) test(`runs.${action} keeps the key and options after an explicit empty workflow body`, async t => {
  const server = await listener(t);
  const client = new AgentRun({ baseUrl: server.base, apiKey: "test-key", maxRetries: 0 });
  await client.runs[action]("r1", {}, { "Idempotency-Key": "once" }, undefined);
  await client.runs[action]("r1", {}, { "Idempotency-Key": "again" }, { timeoutMs: 5000 });
  assert.deepEqual(server.requests.map(r => r.headers["idempotency-key"]), ["once", "again"]);
  assert.deepEqual(server.requests.map(r => JSON.parse(r.body)), [{}, {}]);
  const signal = AbortSignal.abort(new Error("caller stopped"));
  await assert.rejects(client.runs[action]("r1", {}, { "Idempotency-Key": "unsent" }, { signal }), /caller stopped/);
  await assert.rejects(client.runs[action]("r1", {}, undefined, { signal }), /caller stopped/);
  assert.equal(server.requests.length, 2);
});
