import assert from "node:assert/strict";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { main, runLocal } from "../lib/cli.mjs";
import { messagePost } from "../lib/codex.mjs";
import { hostedCapabilities, startPane } from "../lib/pane.mjs";
import { scratch, server } from "./support.mjs";

const first = "America/New_York";
const next = "Asia/Tokyo";
const asked = "2026-04-02T01:00:00Z";
const input = { content: "Today" };

function machine(t) {
  const { env } = scratch("writer");
  const target = { ...env, AGENTRUN_BASE_URL: "https://example.org/v2", AGENTRUN_API_KEY: "fake-test-key" };
  const io = { stdin: { isTTY: true }, stdout: new PassThrough(), stderr: new PassThrough() };
  const seen = { zone: first, offer: true, posts: [], reads: 0 };
  t.mock.method(Intl.DateTimeFormat.prototype, "resolvedOptions", () => ({ timeZone: seen.zone }));
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const path = new URL(url).pathname;
    if (path === "/v2/capabilities") {
      seen.reads++;
      if (seen.offer === null) throw new Error("offline");
      if (seen.offer === "slow") return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
      return Response.json({ features: { messages: { time_zone: seen.offer } } });
    }
    seen.posts.push({ path, key: init.headers.get("idempotency-key"), body: String(init.body) });
    if (seen.lose) {
      seen.lose = false;
      seen.zone = next;
      return Response.json({ error: { code: "idempotency_in_progress", retryable: true, retry_after_ms: 1 } }, { status: 409 });
    }
    return Response.json({ run_id: "r", existing: true, message_id: "m" });
  });
  seen.run = async (...args) => assert.equal(await main(args, target, io), 0);
  seen.terminal = async (run) => {
    const entry = { command: ["codex"], pathParams: [], options: {}, run: async ({ cli }) => {
      const server = cli.targetOf({}, target);
      const options = { cli, target: server, io };
      await run({
        lookup: () => hostedCapabilities(options),
        start: () => startPane({ ...options, say: "agentrun codex", agent: "a", body: { input } }),
        post: messagePost({ ...options, runId: "r", againMs: 1 }),
      });
      return 0;
    } };
    assert.equal(await runLocal(entry, ["codex"], target, io), 0);
  };
  return Object.assign(seen, { io });
}

for (const [name, args, path, body] of [
  ["start", ["start", "a", "--body", JSON.stringify({ input })], "/v2/agents/a/runs", { input }],
  ["message", ["message", "r", "--content", "Today"], "/v2/runs/r/messages", input],
  ["reply", ["message", "r", "--content", "Today", "--question-asked-at", asked], "/v2/runs/r/messages", { ...input, question_asked_at: asked }],
]) {
  test(`interactive ${name} sends the machine zone when offered`, async (t) => {
    const m = machine(t);
    await m.run("runs", ...args);
    assert.equal(m.posts[0].path, path);
    assert.deepEqual(JSON.parse(m.posts[0].body), { ...body, time_zone: first });
    m.zone = next;
    await m.run("runs", ...args);
    assert.notEqual(m.posts[1].key, m.posts[0].key);
    assert.deepEqual(JSON.parse(m.posts[1].body), { ...body, time_zone: next });
  });

  test(`${name} leaves out offsets, empty zones and unsupported fields`, async (t) => {
    const m = machine(t);
    for (const [offer, zone] of [[false, first], ["true", first], [null, first], [true, "+05:30"], [true, "-04"], [true, ""], [true, undefined]]) {
      Object.assign(m, { offer, zone });
      await m.run("runs", ...args);
      assert.deepEqual(JSON.parse(m.posts.at(-1).body), body);
    }
    m.io.stdin.isTTY = false;
    m.zone = first;
    const reads = m.reads;
    await m.run("runs", ...args);
    assert.equal(m.reads, reads);
    assert.deepEqual(JSON.parse(m.posts.at(-1).body), body);
  });
}

for (const zone of [
  "UTC", "Etc/UTC", "UCT", "Etc/UCT", "Universal", "Etc/Universal", "Zulu", "Etc/Zulu",
  "GMT", "Etc/GMT", "GMT0", "Etc/GMT0", "Etc/GMT+5", "Etc/GMT-12", "Greenwich", "Etc/Greenwich", "Etc/Unknown",
]) {
  test(`a machine on ${zone} sends no zone and makes no zone lookup`, async (t) => {
    const m = machine(t);
    const format = t.mock.method(Intl, "DateTimeFormat");
    m.zone = zone;
    await m.run("runs", "start", "a", "--body", JSON.stringify({ input }));
    await m.run("runs", "message", "r", "--content", "Today");
    await m.terminal(async ({ start, post }) => {
      await start();
      await post("Today", { at: asked }, "reply");
    });
    assert.equal(format.mock.calls.some(({ arguments: args }) => args[1]?.timeZone === zone), false);
    assert.equal(m.posts.length, 4);
    assert.equal(m.reads, 0);
    for (const { body } of m.posts) assert.equal(Object.hasOwn(JSON.parse(body), "time_zone"), false);
  });
}

test("a region can have a zero offset and a person can explicitly name UTC", async (t) => {
  const m = machine(t);
  for (const zone of ["Europe/London", "Africa/Abidjan", "Atlantic/Reykjavik"]) {
    m.zone = zone;
    await m.run("runs", "message", "r", "--content", "Today");
    assert.equal(JSON.parse(m.posts.at(-1).body).time_zone, zone);
  }
  m.zone = "UTC";
  await m.run("runs", "message", "r", "--content", "Today", "--time-zone", "UTC");
  assert.equal(JSON.parse(m.posts.at(-1).body).time_zone, "UTC");
  assert.equal(m.reads, 3);
});

test("a keyed retry sends the same bytes after the machine changes zones", async (t) => {
  const m = machine(t);
  m.lose = true;
  await m.run("runs", "message", "r", "--content", "Today");
  assert.equal(JSON.parse(m.posts[0].body).time_zone, first);
  assert.deepEqual(m.posts[1], m.posts[0]);
});

test("a capabilities read that stalls does not hold up a message", { timeout: 2000 }, async (t) => {
  const m = machine(t);
  const timeout = t.mock.method(AbortSignal, "timeout", () => {
    const controller = new AbortController();
    queueMicrotask(() => controller.abort());
    return controller.signal;
  });
  m.offer = "slow";
  await m.run("runs", "message", "r", "--content", "Today");
  assert.deepEqual(JSON.parse(m.posts[0].body), input);
  assert.equal(timeout.mock.calls[0].arguments[0], 2_000);
});

test("explicit zones and raw API requests pass through without a lookup", async (t) => {
  const m = machine(t);
  const body = '{ "content": "Today", "time_zone": "Europe/Rome" }';
  await m.run("runs", "message", "r", "--body", body);
  await m.run("runs", "message", "r", "--content", "Today", "--time-zone", "Europe/Rome");
  await m.run("api", "POST", "/runs/r/messages", "--body", JSON.stringify(input));
  assert.equal(m.reads, 0);
  assert.equal(m.posts[0].body, body);
  assert.equal(JSON.parse(m.posts[1].body).time_zone, "Europe/Rome");
  assert.deepEqual(JSON.parse(m.posts[2].body), input);
});

test("terminal starts, replies and messages take the zone once per send", async (t) => {
  const m = machine(t);
  await m.terminal(async ({ start, post }) => {
    await start();
    m.lose = true;
    await post("Today", { at: asked }, "one");
    await post("Tomorrow", {}, "two");
  });
  assert.deepEqual(JSON.parse(m.posts[0].body), { input, time_zone: first });
  assert.deepEqual(JSON.parse(m.posts[1].body), { ...input, question_asked_at: asked, time_zone: first });
  assert.deepEqual(m.posts[2], m.posts[1]);
  assert.deepEqual(JSON.parse(m.posts[3].body), { content: "Tomorrow", time_zone: next });
});

test("terminal posts omit the zone without an offer or a named zone", async (t) => {
  const m = machine(t);
  for (const [offer, zone] of [[false, first], [null, first], [true, "+05:30"], [true, ""]]) {
    Object.assign(m, { offer, zone });
    await m.terminal(async ({ start, post }) => {
      await start();
      await post("Today", {}, "one");
      await post("Today", { at: asked }, "two");
    });
  }
  for (const { body } of m.posts) assert.equal(Object.hasOwn(JSON.parse(body), "time_zone"), false);
});

for (const failure of ["slow", null]) {
  test(`one terminal retries a ${failure === "slow" ? "stalled" : "failed"} lookup on the next send and keeps the answer`, { timeout: 6_000 }, async (t) => {
    const m = machine(t);
    // The stalled lookup holds nothing that keeps Node running until its own time is up.
    const awake = setInterval(() => {}, 1_000);
    t.after(() => clearInterval(awake));
    await m.terminal(async ({ post }) => {
      m.offer = failure;
      await post("Today", {}, "one");
      m.offer = true;
      await post("Tomorrow", {}, "two");
      m.zone = next;
      await post("Later", {}, "three");
    });
    assert.deepEqual(m.posts.map(({ body }) => JSON.parse(body).time_zone), [undefined, first, next]);
    assert.equal(m.reads, 2);
  });
}

test("a terminal keeps a negative offer but retries an unsuccessful agent lookup", async (t) => {
  const m = machine(t);
  await m.terminal(async ({ lookup, post }) => {
    m.offer = null;
    await lookup();
    m.offer = false;
    await post("Today", {}, "one");
    m.offer = true;
    await post("Tomorrow", {}, "two");
  });
  assert.equal(m.reads, 2);
  assert.deepEqual(m.posts.map(({ body }) => JSON.parse(body)), [input, { content: "Tomorrow" }]);
});

test("the server accepts a keyed start and message again from another zone exactly once", { timeout: 120_000 }, async (t) => {
  const { dir, env } = scratch("zone-replay");
  const { api, data } = await server(t, { data: join(dir, "data"), env });
  const definition = { id: "notes", version: 1, name: "Notes", instructions: "Respond briefly.", skills: [], tools: [] };
  assert.equal((await api("POST", "/agents", { definition })).status, 201);

  // Observe the actual HTTP writes and forward them unchanged to the server process.
  const zones = [];
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (url, init) => {
    if (init?.method === "POST") zones.push(JSON.parse(init.body).time_zone);
    return fetch(url, init);
  });
  let zone;
  const original = Intl.DateTimeFormat.prototype.resolvedOptions;
  t.mock.method(Intl.DateTimeFormat.prototype, "resolvedOptions", function () {
    return { ...original.call(this), timeZone: zone };
  });
  const send = async (from, ...args) => {
    zone = from;
    const io = { stdin: { isTTY: true }, stdout: new PassThrough(), stderr: new PassThrough() };
    assert.equal(await main(["runs", ...args, "--data", data], env, io), 0);
    return JSON.parse(io.stdout.read());
  };
  const start = ["start", "notes", "--body", JSON.stringify({ input }), "--idempotency-key", "start"];
  const { run_id: id } = await send(first, ...start, "--wait");
  assert.ok(id);
  assert.equal((await send(next, ...start)).run_id, id);
  const message = ["message", id, "--content", "Tomorrow", "--idempotency-key", "message"];
  const sent = await send(first, ...message);
  assert.ok(sent.message_id);
  assert.equal((await send(next, ...message)).message_id, sent.message_id);
  assert.deepEqual(zones, [first, next, first, next]);
  await send(next, "wait", id, "--message", sent.message_id);
  assert.deepEqual((await api("GET", "/runs")).body.runs.map((run) => run.run_id), [id]);
  const timeline = await api("GET", `/runs/${id}/timeline`);
  assert.deepEqual(timeline.body.rows.filter((row) => row.kind === "user_message").map((row) => row.text), ["Today", "Tomorrow"]);
});
