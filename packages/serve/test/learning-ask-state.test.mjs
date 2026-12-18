import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { askThroughStore, LEARNING_ASK_PREFIX, startLearningRelay } from "../dist/learning-judge.js";
import { mintSecret, verify } from "../dist/standard-webhooks.js";
import { openPostgresStore, openSqliteStore } from "../dist/store/index.js";
import { dropSchema, freshSchema, PG_URL, raw } from "./store-target.mjs";
import { hookServer, until } from "./trigger-support.mjs";

const at = 1_000_000;
const deadline = at + 10_000;
const timeout = { unjudged: "the host did not answer within 10 s" };
const askOf = (event_id) => ({ kind: "tool_check", agent_id: "agent", run_id: "run", labels: {}, tool: "read", arguments: {}, event_id });
const keyOf = (ask) => LEARNING_ASK_PREFIX + ask.event_id;
const askedOf = (ask) => ({ v: 1, state: "asked", until: deadline, ask });
const dump = (...capture) => { if (process.env.LEARNING_ASK_DUMP) console.log("ASK TRACE", JSON.stringify(capture)); };

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "learning-ask-"));
  const schema = PG_URL ? await freshSchema() : undefined;
  const stores = [];
  const relays = [];
  t.after(async () => {
    await Promise.all(relays.map((relay) => relay.close()));
    await Promise.all(stores.map((store) => store.close()));
    if (schema) await dropSchema(schema);
    rmSync(dir, { recursive: true, force: true });
  });
  const open = async (role) => {
    const store = PG_URL ? await openPostgresStore({ url: PG_URL, role, schema }) : await openSqliteStore({ dataDir: dir, role });
    stores.push(store);
    return store;
  };
  const store = await open("server");
  const relay = (options) => {
    const one = startLearningRelay({ settings: store.settings, now: () => at, pollMs: 1, ...options });
    relays.push(one);
    return one;
  };
  const bytes = async (key) => {
    const db = await raw(schema ? `pg:${schema}` : join(dir, "store.sqlite"));
    try {
      return (await db.get("SELECT value FROM settings WHERE key = ?", key))?.value;
    } finally {
      await db.close();
    }
  };
  return { settings: store.settings, runner: async () => (await open("runner")).settings, relay, bytes };
}

test("a taken ask with a verdict stays pending until its original deadline or orphan sweep", { timeout: 15_000 }, async (t) => {
  const { settings, runner, relay, bytes } = await fixture(t);
  const ask = askOf("legacy");
  const key = keyOf(ask);
  const taken = { ...askedOf(ask), state: "taken", verdict: { keep: true }, answeredAt: at };
  await settings.put(key, taken);
  let scanAt = at;
  let scans = 0;
  const host = await hookServer(t);
  const worker = relay({ settings: { ...settings, all: (...args) => (scans++, settings.all(...args)) }, hook: { url: host.url, secret: mintSecret() }, now: () => scanAt });
  await until(() => scans >= 2, 5_000, "the relay scanned the taken row");
  const pending = await bytes(key);
  assert.equal(pending, JSON.stringify(taken));
  let now = at;
  const out = await askThroughStore(await runner(), ask, deadline, { now: () => now, sleep: async () => { now = deadline; } });
  assert.deepEqual(out, timeout);
  assert.equal(await bytes(key), undefined);
  await settings.put(key, taken);
  scanAt = deadline + 60_000;
  const beforeGrace = scans;
  await until(() => scans >= beforeGrace + 2, 5_000, "the relay scanned at the orphan threshold");
  assert.equal(await bytes(key), pending, "expiry requires crossing the orphan threshold");
  scanAt++;
  await until(async () => (await bytes(key)) === undefined, 5_000, "the relay swept the orphan after the threshold");
  await worker.close();
  assert.equal(host.got.length, 0, "the relay never re-takes this request");
  dump("legacy", pending, out, host.got.length);
});

test("one transition owns the learning relay's conditional settings writes", () => {
  const source = readFileSync(new URL("../src/learning-judge.ts", import.meta.url), "utf8");
  const writes = /\.(putIfAbsent|replaceIf|removeIf)\(/g;
  const owner = /^async function moveAsk\([\s\S]*?^}/m.exec(source)?.[0] ?? "";
  assert.equal((owner ? source.replace(owner, "") : source).match(writes), null, "a mutation bypassed the relay transition");
  assert.deepEqual(new Set([...owner.matchAll(writes)].map((match) => match[1])), new Set(["putIfAbsent", "removeIf", "replaceIf"]));
});

const traced = (settings, trace, methods) => Object.fromEntries(methods.map((name) => [name, (...args) => {
  trace.push([name, ...args]);
  return settings[name](...args);
}]));
const reply = (res, code, body) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(body));

test("relay settings calls, row bytes and signed replies at the answer deadline", { timeout: 15_000 }, async (t) => {
  const { settings, runner, relay, bytes } = await fixture(t);
  const request = await runner();
  const email = { kind: "email_send", event_id: "run:call", agent_id: "agent", run_id: "run", to: ["fixture@example.test"], cc: [], subject: "Test", text: "Hello.", in_reply_to: null };
  for (const [ask, skew, code, response, expected] of [
    [askOf("before"), -1, 200, { verdict: "allow" }, { keep: true }],
    [askOf("at"), 0, 200, { verdict: "refuse", category: "fixture", message: "Denied\nby host." }, { refused: true, category: "fixture", message: "Denied by host." }],
    [askOf("after"), 1, 200, { verdict: "allow" }, timeout],
    [email, 0, 201, { message_id: "<fixture@example.test>" }, { keep: true, message_id: "<fixture@example.test>" }],
    [{ ...email, event_id: "run:bad-call" }, 0, 422, { code: "recipient", message: "Bad address.", fix: "Check the address." },
      { refused: true, category: "recipient", message: "Bad address.", fix: "Check the address." }],
  ]) {
    const key = keyOf(ask);
    const trace = [];
    const rows = [];
    const answered = Promise.withResolvers();
    let now = at;
    let relayAt = at;
    const host = await hookServer(t, (res) => { relayAt = deadline + skew; reply(res, code, response); });
    const secret = mintSecret();
    const result = askThroughStore(traced(request, trace, ["putIfAbsent", "get", "removeIf"]), ask, deadline, {
      now: () => now, sleep: async () => { await answered.promise; now = deadline; },
    });
    await until(async () => (await settings.get(key)) !== undefined, 5_000, "the runner reserved the ask");
    rows.push(await bytes(key));
    let scanned = false;
    const hooked = { url: host.url, secret };
    const writes = traced(settings, trace, ["replaceIf", "removeIf", "all"]);
    const worker = relay({ hook: hooked, emailHook: hooked, now: () => relayAt, settings: {
      ...writes,
      all: (filter) => scanned ? [] : (scanned = true, writes.all(filter)),
      replaceIf: async (...args) => {
        const replaced = await writes.replaceIf(...args);
        rows.push(await bytes(key));
        if (args[2].state === "answered") answered.resolve();
        return replaced;
      },
    } });
    const out = await result;
    await worker.close();
    assert.deepEqual(out, expected);
    assert.equal(await bytes(key), undefined);
    assert.equal(host.got.length, 1);
    const [{ method, headers, body }] = host.got;
    assert.equal(verify(secret, headers, body, at), undefined);
    assert.equal(headers["webhook-id"], ask.event_id);
    assert.equal(body.toString(), JSON.stringify(ask));
    assert.deepEqual(rows.map((row) => JSON.parse(row).state), ["asked", "taken", "answered"]);
    dump("answer", trace, rows, [method, headers["user-agent"], headers["webhook-id"], headers["webhook-timestamp"], body.toString()], out);
  }
});

for (const answerWins of [false, true]) {
  test(`legacy exact take token and requester cleanup race, ${answerWins ? "answer" : "cleanup"} first`, { timeout: 15_000 }, async (t) => {
    const { settings, runner, relay, bytes } = await fixture(t);
    const ask = askOf("race");
    const key = keyOf(ask);
    const staged = { ...askedOf(ask), verdict: { keep: true }, answeredAt: at };
    await settings.put(key, staged);
    const taken = { ...staged, state: "taken" };
    const writing = Promise.withResolvers();
    const publish = Promise.withResolvers();
    const published = Promise.withResolvers();
    const host = await hookServer(t, (res) => reply(res, 200, { verdict: "refuse" }));
    const worker = relay({ hook: { url: host.url, secret: mintSecret() }, settings: {
      ...settings,
      replaceIf: async (key, was, value) => {
        if (value.state !== "answered") return settings.replaceIf(key, was, value);
        writing.resolve();
        await publish.promise;
        const wrote = await settings.replaceIf(key, was, value);
        published.resolve(wrote);
        return wrote;
      },
    } });
    try {
      await until(async () => await bytes(key) === JSON.stringify(taken), 5_000, "the take preserved the exact legacy row");
      await writing.promise;
      let now = at;
      const request = await runner();
      const beforeRemove = async () => {
        if (answerWins) {
          publish.resolve();
          assert.equal(await published.promise, true);
        }
      };
      const out = await askThroughStore({ ...request,
        remove: async (key) => { await beforeRemove(); return request.remove(key); },
        removeIf: async (key, was) => {
          assert.deepEqual(was, taken);
          await beforeRemove();
          return request.removeIf(key, was);
        },
      }, ask, deadline, { now: () => now, sleep: async () => { now = deadline; } });
      publish.resolve();
      assert.deepEqual(out, timeout);
      assert.equal(await published.promise, answerWins);
      const remaining = await bytes(key);
      assert.equal(remaining, answerWins ? JSON.stringify({ ...taken, state: "answered", verdict: { refused: true }, answeredAt: at }) : undefined);
      assert.equal(host.got.length, 1);
      dump("race", answerWins, remaining ?? null, out);
    } finally {
      publish.resolve();
      await worker.close();
    }
  });
}

test("competing runners can reserve only one 64th slot", { timeout: 15_000 }, async (t) => {
  const { settings, runner } = await fixture(t);
  for (let i = 0; i < 63; i++) {
    const ask = askOf(`filled-${i}`);
    await settings.put(keyOf(ask), askedOf(ask));
  }
  const wake = Promise.withResolvers();
  const reserve = Promise.withResolvers();
  const writes = [];
  let now = at;
  let ready = 0;
  const attempt = (request, id) => askThroughStore({ ...request, putIfAbsent: async (...args) => {
    if (++ready === 2) reserve.resolve();
    await reserve.promise;
    const row = await request.putIfAbsent(...args);
    writes.push(row !== undefined);
    return row;
  } }, askOf(id), deadline, { now: () => now, sleep: () => wake.promise });
  const [first, second] = await Promise.all([runner(), runner()]);
  const outcomes = Promise.all([attempt(first, "first"), attempt(second, "second")]);
  try {
    await until(() => writes.length === 2, 5_000, "both reservations returned");
    assert.deepEqual(writes.sort(), [false, true]);
    assert.equal((await settings.all({ prefix: LEARNING_ASK_PREFIX })).length, 64);
  } finally {
    now = deadline;
    wake.resolve();
    dump("capacity", writes, (await outcomes).map((out) => out.unjudged).sort());
  }
});

test("two relay scans take one ask and the relay holds at most eight host requests", { timeout: 15_000 }, async (t) => {
  const { settings, relay } = await fixture(t);
  const sent = [];
  const host = await hookServer(t, (res) => { sent.push(res); });
  const hook = { url: host.url, secret: mintSecret() };
  for (let i = 0; i < 9; i++) {
    const ask = askOf(`ask-${i}`);
    await settings.put(keyOf(ask), askedOf(ask));
  }
  const together = Promise.withResolvers();
  const firstTake = Promise.withResolvers();
  const lost = Promise.withResolvers();
  let scanned = 0;
  let secondScan = false;
  const second = relay({ hook, settings: { ...settings,
    all: async (filter) => {
      if (secondScan) return [];
      secondScan = true;
      const [row] = await settings.all(filter);
      if (++scanned === 2) together.resolve();
      await together.promise;
      return [row];
    },
    replaceIf: async (...args) => {
      await firstTake.promise;
      const took = await settings.replaceIf(...args);
      lost.resolve(took);
      return took;
    },
  } });
  let primaryScans = 0;
  relay({ hook, settings: { ...settings,
    all: async (filter) => {
      const rows = await settings.all(filter);
      if (++primaryScans === 1) {
        if (++scanned === 2) together.resolve();
        await together.promise;
      }
      return rows;
    },
    replaceIf: async (...args) => {
      const took = await settings.replaceIf(...args);
      firstTake.resolve();
      return took;
    },
  } });
  await until(() => sent.length >= 8 && primaryScans >= 2, 5_000, "the relay dispatched its first batch");
  assert.equal(await lost.promise, false, "the second snapshot lost the take CAS");
  assert.equal(sent.length, 8);
  assert.equal(host.got.filter(({ sent }) => sent.event_id === "ask-0").length, 1, "only one relay won the take CAS");
  assert.equal((await settings.get(keyOf(askOf("ask-8")))).state, "asked");
  reply(sent[0], 200, { verdict: "allow" });
  await until(() => sent.length >= 9, 5_000, "a completed answer opened a slot");
  await second.close();
  assert.equal(sent.length, 9);
});
