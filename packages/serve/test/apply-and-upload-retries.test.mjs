// A retry under its Idempotency-Key after the first request's server went down between doing the work and keeping its
// answer: a template's apply finishes the agent the first one made (idempotency.ts keyedMake, template-apply.ts
// resumeApply), and an upload answers the one file (idempotency.ts Making). Never a second agent, trigger or file.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { createIdempotency } from "../dist/idempotency.js";
import { openSqliteStore } from "../dist/store/index.js";
import { WorkspaceUploads } from "../dist/uploads-archil.js";
import { Uploads } from "../dist/uploads.js";
import { archilWorkspace } from "../dist/workspace/index.js";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { storeOn, T0 } from "./store-helpers.mjs";
import { scratch, serve } from "./support.mjs";

const PACKAGE = `---
name: watch
version: 1.0.0
description: Watches a topic.
tools: []
budget: { per_run_usd: 0.5 }
triggers:
  - name: hook
    source: { kind: webhook }
    target: { kind: start_run, input: { content: "Read what came." } }
  - name: daily
    source: { kind: schedule, cron: "0 18 * * *", timezone: UTC }
    target: { kind: start_run, input: { content: "Write today's digest." } }
---
Watch the topic.
`;
const KEY = { "idempotency-key": "apply-1" };

async function folders(t) {
  const root = await scratch(t);
  mkdirSync(join(root, "templates", "watch"), { recursive: true });
  writeFileSync(join(root, "templates", "watch", "agent.md"), PACKAGE);
  return { data: join(root, "agents"), templates: join(root, "templates"), runner: false };
}
/** A server started again on the same data with no kept answer, as one that went down before it kept it leaves. */
const restarted = async (t, server, options) => {
  await server.close();
  await rm(join(options.data, ".idempotency.json"), { force: true });
  return serve(t, options);
};
const apply = ({ api }, body = { parameters: {} }) => api("POST", "/templates/watch/apply", body, KEY);
const triggersOf = (answer) => Object.fromEntries(answer.body.triggers.map((one) => [one.name, one.trigger_id]));

test("a template apply retried after its answer was lost finishes the agent it made: the triggers it had made stay, the missing one is made", { timeout: 120_000 }, async (t) => {
  const options = await folders(t);
  const first = await serve(t, options);
  const made = await apply(first);
  assert.equal(made.status, 201, JSON.stringify(made.body));
  // As if the server went down before its second trigger.
  assert.equal((await first.api("DELETE", `/triggers/${triggersOf(made).daily}`)).status, 204);

  const second = await restarted(t, first, options);
  const other = await apply(second, { parameters: {}, overrides: { approvals: "never" } });
  assert.equal(other.body.error?.code, "idempotency_mismatch", JSON.stringify(other.body));
  const again = await apply(second);
  assert.deepEqual([again.status, again.headers.get("idempotent-replayed"), again.body.agent_id, again.body.agent_change, again.body.revision_id],
    [201, "true", made.body.agent_id, "made", made.body.revision_id], JSON.stringify(again.body));
  assert.deepEqual(Object.keys(triggersOf(again)), ["hook", "daily"]);
  assert.equal(triggersOf(again).hook, triggersOf(made).hook);
  assert.equal((await second.api("GET", "/agents")).body.agents.length, 1);
  assert.equal((await second.api("GET", "/triggers")).body.triggers.length, 2);
  const kept = await apply(second);
  assert.deepEqual([kept.status, kept.body.triggers], [201, again.body.triggers], "and that answer is kept");
});

test("a template apply that failed and was undone makes another agent under the same key, which a later retry finds", { timeout: 120_000 }, async (t) => {
  const options = await folders(t);
  await (await openSqliteStore({ dataDir: options.data, role: "server" })).close();
  const store = await openSqliteStore({ dataDir: options.data, role: "runner" });
  t.after(() => store.close().catch(() => {}));
  let failing = true;
  const triggers = new Proxy(store.triggers, {
    get(target, name) {
      const value = Reflect.get(target, name, target);
      if (typeof value !== "function") return value;
      return name === "create" && failing ? async () => { throw new Error("the store failed"); } : value.bind(target);
    },
  });
  const first = await serve(t, { ...options, store: { agents: store.agents, runs: store.runs, triggers } });
  const refused = await apply(first);
  assert.equal(refused.status, 500, JSON.stringify(refused.body));
  assert.deepEqual((await first.api("GET", "/agents")).body.agents, [], "undone: archived");

  failing = false;
  const made = await apply(first);
  assert.deepEqual([made.status, made.headers.get("idempotent-replayed")], [201, null], JSON.stringify(made.body));
  const again = await apply(await restarted(t, first, options));
  assert.deepEqual([again.status, again.body.agent_id, triggersOf(again)], [201, made.body.agent_id, triggersOf(made)], JSON.stringify(again.body));
});

for (const [where, makeUploads] of [
  ["the uploads disk", async () => new WorkspaceUploads(archilWorkspace(new FakeArchilDisk(), "files"))],
  ["the data directory", async (t) => new Uploads(join(await scratch(t), "uploads"))],
]) {
  test(`an upload retried on another server after the first one's went down answers the one file (${where})`, async (t) => {
    const clock = { now: T0 };
    const { store } = await storeOn(t, { clock });
    const uploads = await makeUploads(t);
    const LEASE = 60_000;
    const server = async (records) => createIdempotency({
      idempotency: new Map(), keptFile: join(await scratch(t), ".idempotency.json"), fingerprintOf: (text) => `${Buffer.from(text).toString("hex")}${"0".repeat(32)}`.slice(-64), settings: store.settings,
      beforeKeep: () => undefined, keyAtWorkAt: () => undefined, linkOrigin: () => "", runOfOrigin: async () => undefined, readRun: async () => undefined, receiptOf: async () => undefined,
      replays: { records, leaseMs: LEASE },
    });
    /** One that goes down once its work is done: no answer kept, its slot not let go. */
    const dying = await server({ ...store.replays, renew: async () => false, answer: async () => "lost" });
    const next = await server(store.replays);
    const request = (key) => ({ headers: { "idempotency-key": key } });
    const send = async (keys, key) => {
      const received = await uploads.take(new URLSearchParams({ path: "notes.md" }), "text/markdown", [Buffer.from("# notes\n")]);
      try {
        return (await keys.idempotent(request(key), "/files", received.fingerprint, async (_, making) => ({ status: 201, body: await received.commit(making) }))).body.file;
      } finally {
        await received.discard();
      }
    };
    const reserve = async (keys, key) => {
      const body = { path: "later.txt", size_bytes: 3 };
      return (await keys.idempotent(request(key), "/files", body, async (_, making) => ({ status: 201, body: await uploads.reserve(body, making) }))).body.file;
    };
    for (const [make, key] of [[send, "sent"], [reserve, "reserved"]]) {
      const first = await make(dying, key);
      await assert.rejects(make(next, key), (error) => error.code === "idempotency_in_progress", "not before its lease ran out");
      clock.now += LEASE + 1;
      assert.deepEqual(await make(next, key), first);
      assert.deepEqual(await make(next, key), first, "kept now");
      assert.notEqual((await make(next, `${key} too`)).file_id, first.file_id, "another key's is its own");
    }
    assert.equal((await uploads.ids()).length, 4);
  });
}

test("an upload whose first request went down before it wrote the file is made by the retry", async (t) => {
  const uploads = new WorkspaceUploads(archilWorkspace(new FakeArchilDisk(), "files"));
  const making = { id: "019b0000-0000-7000-8000-000000000001", again: true };
  const file = (await uploads.reserve({ path: "a.txt", size_bytes: 1 }, making)).file;
  assert.equal(file.file_id, making.id);
  assert.deepEqual(await uploads.ids(), [making.id]);
});
