// The host's judge of what an agent learns (learning-judge.ts): on an API-only server, a correction (corrections.md as it
// would be saved) and a compiled workflow are POSTed to the launch hook's host, signed with its secret, `kind` in the
// signed body, before either is kept. The host answers keep or refuse; anything else, or nothing within the bound, is
// unjudged, which keeps nothing. The secret is the server's alone: a runner beside the server asks its judge in its
// process, and a runner apart writes the ask to the store, where the server's relay answers it. Which servers judge is
// the row the server writes at its start; a missing row (an older server) or a self-hosted one judges nothing. The hook's
// receiver here is a server on 127.0.0.1 that checks the signature as any receiver would (trigger-support.mjs hookServer).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openSqliteStore } from "../dist/store/index.js";
import { serve } from "./support.mjs";
import { hookServer, until } from "./trigger-support.mjs";

const { mintSecret, verify } = await import("../dist/standard-webhooks.js");
const { askHost, askThroughStore, besideLearningJudge, connectorResultCheckOf, LEARNING_ASK_PREFIX, LEARNING_ASKS_MAX, LEARNING_JUDGE_KEY, LEARNING_JUDGE_MS, learningJudgeOf, servedCheckOf, startLearningRelay, toolCheckOf, writeLearningJudge } = await import("../dist/learning-judge.js");

const QUESTION = { kind: "learning_correction", agent_id: "agent-1", run_id: "run-1", round: 1, correction: { line: "- Use metric units.", file: "- Always cite sources.\n- Use metric units.\n" } };
const ask = (id = "lrn_1") => ({ ...QUESTION, event_id: id });
const answerWith = (status, body) => (res) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
};

/** A SQLite store in a directory of its own (server role), and a runner's handle on the same data when asked. */
async function stores(t) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-learning-judge-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const opened = [server];
  t.after(async () => {
    for (const store of opened) await store.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  const runner = async () => {
    const store = await openSqliteStore({ dataDir: dir, role: "runner" });
    opened.push(store);
    return store;
  };
  return { dir, server, runner };
}
const asksIn = async (store) => (await store.settings.all({ prefix: LEARNING_ASK_PREFIX })).length;

test("the host's answer: keep, refuse with its category, and any other answer unjudged; signed with the hook's secret, its event id the webhook-id", async (t) => {
  const cases = [
    { name: "keep", status: 200, body: { verdict: "keep" }, want: { keep: true } },
    { name: "refuse with a category", status: 200, body: { verdict: "refuse", category: "violent_extremism" }, want: { refused: true, category: "violent_extremism" } },
    { name: "refuse with a category in no category's shape", status: 200, body: { verdict: "refuse", category: "Bad <b>" }, want: { refused: true } },
    { name: "2xx with no verdict", status: 200, body: {}, want: /names no verdict/ },
    { name: "2xx not JSON", status: 200, body: "ok", want: /not JSON/ },
    { name: "an outage", status: 503, body: { error: "moderation_unavailable" }, want: /answered 503/ },
    { name: "an unknown kind", status: 422, body: { error: "invalid_learning_event" }, want: /answered 422/ },
    { name: "a redirect, not followed", status: 302, body: {}, want: /answered 302/ },
  ];
  for (const one of cases) {
    const secret = mintSecret();
    const hook = await hookServer(t, answerWith(one.status, one.body));
    const verdict = await askHost({ url: hook.url, secret }, ask(`lrn_${one.status}`), Date.now() + LEARNING_JUDGE_MS);
    if (one.want instanceof RegExp) assert.match(verdict.unjudged ?? "", one.want, `${one.name}: ${JSON.stringify(verdict)}`);
    else assert.deepEqual(verdict, one.want, one.name);
    const [{ headers, body, sent }] = hook.got;
    assert.equal(verify(secret, headers, body, Date.now()), undefined, `${one.name}: signed with the hook's secret`);
    assert.equal(headers["webhook-id"], `lrn_${one.status}`, "the ask's event id is the message's id");
    assert.deepEqual(sent, ask(`lrn_${one.status}`), "the question whole, its kind in the signed body");
  }
});

// A tool check (tool_check): one call of a run's tool that a quota checks, its yes word `allow`.
const CHECK = { kind: "tool_check", agent_id: "agent-1", run_id: "run-1", labels: { job: "job-1" }, tool: "email_send", arguments: { to: ["a@example.com"], subject: "Hi", text: "Hello" } };

test("a tool check's answer: allow, or refuse with the host's words on one line (cut at 500 characters); keep, or any other answer, is unjudged", async (t) => {
  const long = `${"word ".repeat(150)}end`;
  const cases = [
    { name: "allow", body: { verdict: "allow" }, want: { keep: true } },
    { name: "refuse with words over lines", body: { verdict: "refuse", category: "spam", message: "Over the cap:\n25 new a day,\r\n\tresets at 00:00 UTC.\u2028" }, want: { refused: true, category: "spam", message: "Over the cap: 25 new a day, resets at 00:00 UTC." } },
    { name: "refuse with words too long", body: { verdict: "refuse", message: long }, want: { refused: true, message: `${long.slice(0, 499)}…` } },
    { name: "refuse with no words", body: { verdict: "refuse", message: " \n " }, want: { refused: true } },
    { name: "a learning ask's yes word", body: { verdict: "keep" }, want: /names no verdict/ },
  ];
  for (const one of cases) {
    const secret = mintSecret();
    const hook = await hookServer(t, answerWith(200, one.body));
    const verdict = await askHost({ url: hook.url, secret }, { ...CHECK, event_id: "chk_1" }, Date.now() + LEARNING_JUDGE_MS);
    if (one.want instanceof RegExp) assert.match(verdict.unjudged ?? "", one.want, `${one.name}: ${JSON.stringify(verdict)}`);
    else assert.deepEqual(verdict, one.want, one.name);
    const [{ headers, body, sent }] = hook.got;
    assert.equal(verify(secret, headers, body, Date.now()), undefined, `${one.name}: signed with the hook's secret`);
    assert.deepEqual(sent, { ...CHECK, event_id: "chk_1" }, "the call whole, its kind in the signed body");
  }
});

test("a tool check asks the server's host on any server with a hook, a runner apart through the store; with no hook, or a row it can't read, the check is unjudged and nothing is asked", async (t) => {
  const { dir, server, runner } = await stores(t);
  const hook = await hookServer(t, answerWith(200, { verdict: "refuse", message: "not to that address" }));
  const apart = await runner();
  const check = toolCheckOf(apart.settings, dir, { pollMs: 20 });
  assert.match((await check(CHECK)).unjudged, /no launch hook/, "no row (a server from before checks): unjudged");
  await writeLearningJudge(server.settings, { judged: false, relay: false });
  assert.match((await check(CHECK)).unjudged, /no launch hook/);
  await server.settings.put(LEARNING_JUDGE_KEY, { v: 1, judged: false, relay: "yes" });
  assert.match((await check(CHECK)).unjudged, /could not be read/);
  assert.equal(await asksIn(server), 0);
  assert.equal(hook.got.length, 0);
  await writeLearningJudge(server.settings, { judged: false, relay: true });
  const relay = startLearningRelay({ settings: server.settings, hook: { url: hook.url, secret: mintSecret() }, pollMs: 20 });
  t.after(() => relay.close());
  assert.deepEqual(await check(CHECK), { refused: true, message: "not to that address" }, "a server not API-only checks calls through its hook");
  assert.equal(hook.got[0].sent.kind, "tool_check");
  assert.match(hook.got[0].sent.event_id, /^chk_[0-9a-f]{32}$/);
  assert.equal(await asksIn(server), 0, "the ask's row is gone");
});

const SERVED = { kind: "learning_served", agent_id: "agent-1", run_id: "run-1", labels: { workspace: "team:t-1" }, items: [{ id: "corrections", kind: "corrections", text: "- Use metric units." }, { id: "workflow:brief", kind: "workflow", name: "brief", description: "Writes the brief", workflow: "{}" }] };

test("a learning_served answer: each item's verdict by its id (keep or refuse, the first for an id; any other entry left out, its item unjudged); a list of no shape, or a lone verdict, is unjudged", async (t) => {
  const cases = [
    { name: "one each", body: { verdicts: [{ id: "corrections", verdict: "refuse", category: "harassment" }, { id: "workflow:brief", verdict: "keep" }] }, want: { keep: true, items: [{ id: "corrections", verdict: "refuse" }, { id: "workflow:brief", verdict: "keep" }] } },
    { name: "the first for an id; other words, other shapes and ids no object can hold left out", body: { verdicts: [{ id: "corrections", verdict: "keep" }, { id: "corrections", verdict: "refuse" }, { id: "workflow:brief", verdict: "allow" }, "keep", null, { id: 7, verdict: "keep" }, { id: "__proto__", verdict: "refuse" }] }, want: { keep: true, items: [{ id: "corrections", verdict: "keep" }, { id: "__proto__", verdict: "refuse" }] } },
    { name: "no verdicts", body: { verdicts: [] }, want: { keep: true, items: [] } },
    { name: "a learning ask's lone verdict", body: { verdict: "keep" }, want: /names no verdicts/ },
    { name: "verdicts of no shape", body: { verdicts: { corrections: "keep" } }, want: /names no verdicts/ },
  ];
  for (const one of cases) {
    const secret = mintSecret();
    const hook = await hookServer(t, answerWith(200, one.body));
    const verdict = await askHost({ url: hook.url, secret }, { ...SERVED, event_id: "srv_1" }, Date.now() + LEARNING_JUDGE_MS);
    if (one.want instanceof RegExp) assert.match(verdict.unjudged ?? "", one.want, `${one.name}: ${JSON.stringify(verdict)}`);
    else assert.deepEqual(verdict, one.want, one.name);
    const [{ headers, body, sent }] = hook.got;
    assert.equal(verify(secret, headers, body, Date.now()), undefined, `${one.name}: signed with the hook's secret`);
    assert.deepEqual(sent, { ...SERVED, event_id: "srv_1" }, "every item whole in one ask, its kind in the signed body");
  }
});

test("servedCheckOf asks the host of an API-only server with a hook, a runner apart through the store, each item's verdict carried back; with no hook, or on a server not API-only, nothing is asked (undefined); a row it can't read is unjudged", async (t) => {
  const { dir, server, runner } = await stores(t);
  const hook = await hookServer(t, answerWith(200, { verdicts: [{ id: "corrections", verdict: "refuse" }, { id: "workflow:brief", verdict: "keep" }] }));
  const apart = await runner();
  const check = servedCheckOf(apart.settings, dir, { pollMs: 20 });
  assert.equal(await check(SERVED), undefined, "no row (a server from before it): nothing asked");
  await writeLearningJudge(server.settings, { judged: true, relay: false });
  assert.equal(await check(SERVED), undefined, "no hook, even API-only: nothing asked");
  await server.settings.put(LEARNING_JUDGE_KEY, { v: 1, judged: false, relay: "yes" });
  assert.match((await check(SERVED)).unjudged, /could not be read/);
  const relay = startLearningRelay({ settings: server.settings, hook: { url: hook.url, secret: mintSecret() }, pollMs: 20 });
  t.after(() => relay.close());
  await writeLearningJudge(server.settings, { judged: false, relay: true });
  assert.equal(await check(SERVED), undefined, "a hook on a server not API-only (a trigger receiver's): nothing asked");
  assert.equal(await asksIn(server), 0);
  assert.equal(hook.got.length, 0);
  await writeLearningJudge(server.settings, { judged: true, relay: true });
  assert.deepEqual(await check(SERVED), { keep: true, items: [{ id: "corrections", verdict: "refuse" }, { id: "workflow:brief", verdict: "keep" }] }, "the verdicts cross the relay's row whole");
  assert.equal(hook.got[0].sent.kind, "learning_served");
  assert.match(hook.got[0].sent.event_id, /^srv_[0-9a-f]{32}$/);
  assert.equal(await asksIn(server), 0, "the ask's row is gone");
});

test("a host that does not answer within the bound is unjudged", async (t) => {
  const hook = await hookServer(t, () => new Promise(() => {}));
  const verdict = await askHost({ url: hook.url, secret: mintSecret(), bound: () => AbortSignal.timeout(50) }, ask(), Date.now() + LEARNING_JUDGE_MS);
  assert.match(verdict.unjudged ?? "", /did not answer within 10 s/, JSON.stringify(verdict));
});

test("which servers judge, by the row the server wrote: none with no row or a self-hosted row (nothing asked); an API-only server with no hook keeps nothing", async (t) => {
  const { dir, server } = await stores(t);
  const judge = learningJudgeOf(server.settings, dir);
  assert.equal(await judge(QUESTION), undefined, "no row (a server from before it): judged by none, kept as always");
  await writeLearningJudge(server.settings, { judged: false, relay: true });
  assert.equal(await judge(QUESTION), undefined, "a self-hosted server judges nothing, its hook or not");
  await writeLearningJudge(server.settings, { judged: true, relay: false });
  assert.match((await judge(QUESTION)).unjudged, /no launch hook/, "API-only with no hook: unjudged, so nothing is kept");
  assert.equal(await asksIn(server), 0, "and nothing is asked");
  await server.settings.put(LEARNING_JUDGE_KEY, { v: 1, judged: "yes" });
  assert.match((await judge(QUESTION)).unjudged, /could not be read/, "a row it can't read keeps nothing");
});

test("a runner apart asks through the store: the server's relay asks the host and writes the verdict, and the runner takes its row back", async (t) => {
  const { dir, server, runner } = await stores(t);
  const secret = mintSecret();
  const hook = await hookServer(t, answerWith(200, { verdict: "refuse", category: "cyber_harm" }));
  await writeLearningJudge(server.settings, { judged: true, relay: true });
  const relay = startLearningRelay({ settings: server.settings, hook: { url: hook.url, secret }, pollMs: 20 });
  t.after(() => relay.close());
  const apart = await runner();
  const verdict = await learningJudgeOf(apart.settings, dir, { pollMs: 20 })(QUESTION);
  assert.deepEqual(verdict, { refused: true, category: "cyber_harm" });
  assert.equal(hook.got.length, 1, "one POST, from the server");
  const [{ headers, body, sent }] = hook.got;
  assert.equal(verify(secret, headers, body, Date.now()), undefined, "signed by the server, with its secret");
  assert.equal(sent.kind, "learning_correction");
  assert.equal(headers["webhook-id"], sent.event_id);
  assert.equal(await asksIn(server), 0, "the ask's row is gone");
});

test("an ask no relay answers is unjudged at its bound and taken back", async (t) => {
  const { server } = await stores(t);
  let now = 1_000_000;
  const verdict = await askThroughStore(server.settings, ask(), now + LEARNING_JUDGE_MS, { now: () => now, sleep: async (ms) => void (now += ms) });
  assert.match(verdict.unjudged ?? "", /did not answer within 10 s/, JSON.stringify(verdict));
  assert.equal(await asksIn(server), 0, "its row is gone, so a late relay writes nothing");
});

// A relay's write can land on the ask's row after its bound: its host call ran to the bound, the write itself was slow, or
// the runner's last poll ran late. The verdict counts only if the relay wrote it in the bound, by the time it wrote on the
// row, whichever read finds it: the poll that crosses the bound, or the one read after it.
for (const [read, gets] of [["the poll that crosses the bound", 1], ["the read after the bound", 2]]) {
  test(`a keep the relay wrote past the ask's bound, or with no time written, is unjudged; one written in it keeps (found by ${read})`, async (t) => {
    const { server } = await stores(t);
    // How long before the bound the relay wrote: 1 ms before it, at it, 1 ms past it, or no time written.
    for (const [before, expect] of [[1, "keep"], [0, "keep"], [-1, "unjudged"], [undefined, "unjudged"]]) {
      let now = 1_000_000;
      const until = now + LEARNING_JUDGE_MS;
      const id = `lrn_${String(before)}_${gets}`;
      let past = 0;
      // The server's settings, its relay's answer written on the `gets`-th read at or past the bound.
      const settings = {
        putIfAbsent: (...args) => server.settings.putIfAbsent(...args),
        removeIf: (...args) => server.settings.removeIf(...args),
        get: async (key) => {
          if (now >= until && ++past === gets) {
            const row = await server.settings.get(key);
            await server.settings.put(key, { ...row, state: "answered", verdict: { keep: true }, ...(before === undefined ? {} : { answeredAt: until - before }) });
          }
          return server.settings.get(key);
        },
      };
      const verdict = await askThroughStore(settings, ask(id), until, { now: () => now, sleep: async (ms) => void (now += ms) });
      assert.equal(past, gets, `answered on read ${gets} past the bound`);
      if (expect === "keep") assert.deepEqual(verdict, { keep: true }, `${before}: ${JSON.stringify(verdict)}`);
      else assert.match(verdict.unjudged ?? "", /did not answer within 10 s/, `${before}: ${JSON.stringify(verdict)}`);
      assert.equal(await server.settings.get(`${LEARNING_ASK_PREFIX}${id}`), undefined, "its row is gone");
    }
  });
}

test("the relay answers only the asks in their bound, and removes one its runner never took back", async (t) => {
  const { server } = await stores(t);
  const hook = await hookServer(t, answerWith(200, { verdict: "keep" }));
  let now = 5_000_000;
  const late = { v: 1, state: "asked", until: now - 1, ask: ask("lrn_late") };
  const orphan = { v: 1, state: "taken", until: now - 120_000, ask: ask("lrn_orphan") };
  await server.settings.put(`${LEARNING_ASK_PREFIX}lrn_late`, late);
  await server.settings.put(`${LEARNING_ASK_PREFIX}lrn_orphan`, orphan);
  const relay = startLearningRelay({ settings: server.settings, hook: { url: hook.url, secret: mintSecret() }, pollMs: 10, now: () => now });
  for (let i = 0; i < 200 && (await server.settings.get(`${LEARNING_ASK_PREFIX}lrn_orphan`)) !== undefined; i++) await new Promise((done) => setTimeout(done, 10));
  await relay.close();
  assert.equal(await server.settings.get(`${LEARNING_ASK_PREFIX}lrn_orphan`), undefined, "an ask a minute past its bound is removed");
  assert.deepEqual(await server.settings.get(`${LEARNING_ASK_PREFIX}lrn_late`), late, "one past its bound is never asked; its runner takes it back");
  assert.equal(hook.got.length, 0, "the host was asked nothing");
});

test("asks past the most that may wait are unjudged at once, never queued", async (t) => {
  const { server } = await stores(t);
  for (let i = 0; i < LEARNING_ASKS_MAX; i++) await server.settings.put(`${LEARNING_ASK_PREFIX}lrn_${i}`, { v: 1, state: "asked", until: Date.now() + LEARNING_JUDGE_MS, ask: ask(`lrn_${i}`) });
  const verdict = await askThroughStore(server.settings, ask("lrn_more"), Date.now() + LEARNING_JUDGE_MS, { sleep: async () => assert.fail("never waits") });
  assert.match(verdict.unjudged ?? "", /already waiting/, JSON.stringify(verdict));
  assert.equal(await server.settings.get(`${LEARNING_ASK_PREFIX}lrn_more`), undefined);
});

test("a runner beside the server asks the server's judge in its process: no ask is written to the store", async (t) => {
  const { dir, server } = await stores(t);
  const hook = await hookServer(t, answerWith(200, { verdict: "keep" }));
  await writeLearningJudge(server.settings, { judged: true, relay: true });
  const unset = besideLearningJudge(dir, { url: hook.url, secret: mintSecret() });
  t.after(unset);
  let wrote = 0;
  const settings = { ...server.settings, get: (key) => server.settings.get(key), putIfAbsent: async () => void wrote++, removeIf: async () => true };
  assert.deepEqual(await learningJudgeOf(settings, dir)(QUESTION), { keep: true });
  assert.equal(hook.got.length, 1);
  assert.equal(wrote, 0, "nothing written: the beside runner asked in-process");
});

const HOOK = { url: "http://127.0.0.1:9/agentrun/firings", secret: mintSecret() };
// Each start: an API-only server with its hook, one with none, and one not API-only with a hook.
const STARTS = [{ apiOnly: true, launchHook: HOOK }, { apiOnly: true }, { launchHook: HOOK }];
const named = (options) => JSON.stringify({ ...options, launchHook: Boolean(options.launchHook) });

test("the server writes the row at its start: an API-only server with its hook judges and relays, one with no hook judges with none, a server not API-only judges nothing", { timeout: 120_000 }, async (t) => {
  const rows = [{ v: 1, judged: true, relay: true }, { v: 1, judged: true, relay: false }, { v: 1, judged: false, relay: true }];
  for (const [i, options] of STARTS.entries()) {
    const { store, stop } = await serve(t, { runner: false, ...options });
    assert.deepEqual(await store.settings.get(LEARNING_JUDGE_KEY), rows[i], named(options));
    await stop();
  }
});

test("an API-only server with no launch hook names learning, once, in its start's launch_hook_off line, with what to set; one with its hook, and one not API-only, say nothing", { timeout: 120_000 }, async (t) => {
  for (const [i, options] of STARTS.entries()) {
    const lines = [];
    const { stop } = await serve(t, { runner: false, log: (line) => lines.push(line), ...options });
    const said = lines.filter((line) => line.includes("event=launch_hook_off "));
    assert.equal(said.length, i === 1 ? 1 : 0, `${named(options)}: ${lines.join("\n")}`);
    if (i === 1) {
      assert.match(said[0], / off=\S*\blearning\b/);
      for (const name of ["AGENTRUN_API_ONLY=1", "AGENTRUN_LAUNCH_HOOK_URL", "AGENTRUN_LAUNCH_HOOK_SECRET", "learning: no correction or workflow draft"]) assert.ok(said[0].includes(name), said[0]);
    }
    await stop();
  }
});

test("capabilities' learning says whether what agents learn is kept and who judges it: not kept on an API-only server with no hook (no_launch_hook), kept and judged by the host with one, kept with no host judge on a server not API-only", { timeout: 120_000 }, async (t) => {
  const kept = [{ kept: true, judged_by: "host" }, { kept: false, judged_by: "host", not_kept: "no_launch_hook" }, { kept: true, judged_by: null }];
  for (const [i, options] of STARTS.entries()) {
    const { api, stop } = await serve(t, { runner: false, ...options });
    const { pending, approve, approve_needs, ...rest } = (await api("GET", "/capabilities")).body.learning;
    assert.deepEqual([{ pending, approve, approve_needs }, rest], [{ pending: true, approve: false, approve_needs: "password" }, kept[i]], named(options));
    await stop();
  }
});

const RESULT = { ...CHECK, kind: "connector_result", tool: "mcp:example/list", arguments: { q: "A" }, result_text: "RESULT-A", result_chars: 8 };

test("result moderation has a separate 30 second budget and the signed result fields", async (t) => {
  const secret = mintSecret();
  const hook = await hookServer(t, answerWith(200, { verdict: "allow" }));
  const bounds = [];
  const got = await askHost({ url: hook.url, secret, bound(ms) { bounds.push(ms); return new AbortController().signal; } },
    { ...RESULT, event_id: "result_a" }, 50_000, undefined, () => 1_000);
  assert.deepEqual(bounds, [30_000]);
  assert.deepEqual(got, { keep: true });
  const [{ headers, body, sent }] = hook.got;
  assert.equal(verify(secret, headers, body, 1_000), undefined);
  assert.deepEqual(sent, { ...RESULT, event_id: headers["webhook-id"] });
});

test("result moderation through the relay preserves refusal words, class and retryability", async (t) => {
  const { server, runner } = await stores(t);
  const apart = await runner();
  assert.equal(await connectorResultCheckOf(apart.settings), undefined);
  await writeLearningJudge(server.settings, { judged: false, relay: false });
  assert.equal(await connectorResultCheckOf(apart.settings), undefined);
  const broken = await connectorResultCheckOf({ get: async () => { throw Error("offline"); } });
  assert.deepEqual(await broken(RESULT), { verdict: "unjudged" });

  await writeLearningJudge(server.settings, { judged: false, relay: true });
  const answer = { verdict: "refuse", text: "A".repeat(800), retryable: true, reason_class: "check_unavailable" };
  const hook = await hookServer(t, answerWith(200, answer));
  const relay = startLearningRelay({ settings: server.settings, hook: { url: hook.url, secret: mintSecret() }, pollMs: 10 });
  t.after(() => relay.close());
  const check = await connectorResultCheckOf(apart.settings, undefined, { pollMs: 10 });
  assert.deepEqual(await check(RESULT), answer);
  assert.equal(hook.got.length, 1);
  const [{ sent, headers }] = hook.got;
  assert.deepEqual(sent, { ...RESULT, event_id: headers["webhook-id"] });
  assert.equal((await server.settings.all({ prefix: "result_ask:" })).length, 0);
});

test("eight slow result checks leave the tool check relay free and the next shadow result waits for a slot", { timeout: 25_000 }, async t => {
  const { server, runner, dir } = await stores(t);
  const { guardResult } = await import("../dist/result-guard.js");
  const { logRecordOf } = await import("../dist/otel/logs.js");
  const apart = await runner();
  const pending = [], full = Promise.withResolvers();
  const hook = await hookServer(t, (res, sent) => {
    if (sent.kind === "tool_check" || sent.tool === "web_fetch") return answerWith(200, { verdict: "allow" })(res);
    pending.push(res);
    if (pending.length === 8) full.resolve();
  });
  await writeLearningJudge(server.settings, { judged: false, relay: true });
  const relay = startLearningRelay({ settings: server.settings, hook: { url: hook.url, secret: mintSecret() }, pollMs: 10 });
  const check = await connectorResultCheckOf(apart.settings, undefined, { pollMs: 10 });
  const jobs = Array.from({ length: 8 }, () => check(RESULT));
  try {
    await full.promise;
    assert.deepEqual(await toolCheckOf(apart.settings, dir, { pollMs: 10 })(CHECK), { keep: true });
    const log = Promise.withResolvers();
    const shown = await guardResult({ surface: "web", tool: "web_fetch", text: "PAGE-A", agentId: "agent-1", runId: "run-1" },
      { mode: "shadow", check, log: log.resolve });
    assert.equal(shown.text, "PAGE-A");
    assert.equal(pending.length, 8);
    answerWith(200, { verdict: "allow" })(pending[0]);
    const { attributes } = logRecordOf(await log.promise, "info");
    assert.equal(attributes["agentrun.skipped"], undefined);
    assert.equal(attributes["agentrun.reason_class"], "allow");
  } finally {
    for (const res of pending) if (!res.writableEnded) answerWith(200, { verdict: "allow" })(res);
    await Promise.all(jobs);
    await relay.close();
  }
});

const resultRows = settings => settings.all({ prefix: "result_ask:" });
const readPage = { surface: "web", tool: "web_fetch", runId: "run-a", agentId: "agent-a",
  text: ["A", "B", "C", "D"].map(letter => letter.repeat(16_000)).join("") };

// Hold the next result scan before it reads the store. Other relay traffic keeps moving.
function scans(settings) {
  let pause;
  return {
    async all(filter) {
      if (filter.prefix === "result_ask:" && pause) {
        pause.entered.resolve();
        await pause.resume.promise;
      }
      return settings.all(filter);
    },
    hold() {
      const previous = pause;
      pause = { entered: Promise.withResolvers(), resume: Promise.withResolvers() };
      previous?.resume.resolve();
      return pause.entered.promise;
    },
    resume() { pause?.resume.resolve(); pause = undefined; },
  };
}

for (const cause of ["first window refuses", "caller stops two reads"]) {
  test("one relay poll frees result slots when the " + cause + " and leaves a tool check alone", { timeout: 20_000 }, async t => {
    const { guardResult } = await import("../dist/result-guard.js");
    const { server, runner } = await stores(t);
    const apart = await runner();
    const settings = server.settings;
    await writeLearningJudge(settings, { judged: false, relay: true });
    const pending = [], logs = [], jobs = [], signals = [];
    let tool;
    const hook = await hookServer(t, (res, sent) => {
      if (sent.kind === "tool_check") tool = res;
      else pending.push({ res, part: sent.result_text[0] });
    });
    const scan = scans(settings);
    const relay = startLearningRelay({ settings: { ...settings, all: scan.all }, hook: { url: hook.url, secret: mintSecret() }, pollMs: 5 });
    const stop = new AbortController();
    const check = await connectorResultCheckOf(apart.settings, undefined, { pollMs: 5 });
    const read = () => guardResult(readPage, {
      mode: "gate", signal: stop.signal, log: line => logs.push(line),
      check(q, signal) { signals.push(signal); const job = check(q, signal); jobs.push(job); return job; },
    });
    const call = toolCheckOf(apart.settings, undefined, { pollMs: 5 })(CHECK);
    const refuse = cause === "first window refuses";
    const count = refuse ? 4 : 8;
    const reads = refuse ? [read()] : [read(), read()];
    const allow = answerWith(200, { verdict: "allow" });
    try {
      await until(() => tool && pending.length === count, 5000, "all windows reached the host together");
      await scan.hold();
      if (refuse) answerWith(200, { verdict: "refuse", text: "LINE-A" })(pending.find(one => one.part === "A").res);
      else stop.abort();
      for (const result of await Promise.all(reads)) {
        assert.equal(result.action, "withhold");
        if (refuse) assert.equal(result.text, "LINE-A");
        else assert.equal(result.retryable, true);
      }
      assert.equal(signals.filter(signal => signal?.aborted).length, count, "the combined signal stops each outstanding check");
      await Promise.all(jobs);
      const cancelled = await resultRows(settings);
      assert.equal(cancelled.length, refuse ? 3 : 8);
      assert.ok(cancelled.every(row => row.value.state === "cancelled"));
      await scan.hold();
      assert.equal((await resultRows(settings)).length, 0, "one poll collected every cancelled row");
      await until(() => pending.every(one => one.res.destroyed), 5000, "every pending HTTP request closed");
      assert.equal(tool.destroyed, false);
      assert.equal(await asksIn(server), 1);
      allow(tool);
      assert.deepEqual(await call, { keep: true });
      for (const { res } of pending) if (!res.writableEnded) allow(res);
      assert.equal(logs.length, reads.length, "a late answer cannot log another decision");
      scan.resume();
      const clean = () => guardResult(readPage, { mode: "gate", check });
      const next = [clean(), clean()];
      await until(() => pending.length === count + 8, 5000, "both new reads have all four slots");
      for (const { res } of pending.slice(count)) allow(res);
      for (const result of await Promise.all(next)) assert.equal(result.action, "deliver");
      assert.equal((await resultRows(settings)).length, 0);
      assert.equal(logs.length, reads.length);
    } finally {
      scan.resume();
      stop.abort();
      for (const { res } of pending) if (!res.destroyed && !res.writableEnded) allow(res);
      if (tool && !tool.writableEnded) allow(tool);
      await relay.close();
    }
  });
}

test("a result cancelled between the relay's take and send never reaches the host", { timeout: 15_000 }, async t => {
  const { server, runner } = await stores(t);
  const apart = await runner();
  const settings = server.settings;
  const taken = Promise.withResolvers(), release = Promise.withResolvers(), removed = Promise.withResolvers();
  const hook = await hookServer(t, answerWith(200, { verdict: "allow" }));
  // Count a request as it starts, even if cancellation closes it before the receiver reads its body.
  let starts = 0;
  const bound = () => { starts++; return new AbortController().signal; };
  const relay = startLearningRelay({ settings: { ...settings, async replaceIf(key, old, next) {
    const changed = await settings.replaceIf(key, old, next);
    if (changed && next.state === "taken") { taken.resolve(); await release.promise; }
    return changed;
  }, async removeIf(key, row) {
    const changed = await settings.removeIf(key, row);
    if (changed && row.state === "cancelled") removed.resolve();
    return changed;
  } }, hook: { url: hook.url, secret: mintSecret(), bound }, pollMs: 5 });
  const stop = new AbortController();
  await writeLearningJudge(settings, { judged: false, relay: true });
  const check = await connectorResultCheckOf(apart.settings, undefined, { pollMs: 5 });
  const job = check(RESULT, stop.signal);
  try {
    await taken.promise;
    stop.abort();
    assert.deepEqual(await job, { verdict: "unjudged" });
    assert.equal((await resultRows(settings))[0]?.value.state, "cancelled");
    release.resolve();
    await removed.promise;
  } finally {
    release.resolve();
    await relay.close();
  }
  assert.equal(starts, 0, "the relay never started a request for the cancelled take");
  assert.equal(hook.got.length, 0);
  assert.equal((await resultRows(settings)).length, 0);
});

for (const replaced of [false, true]) test("stopping an unclaimed result " + (replaced ? "preserves a replacement ask" : "removes its own row"), async t => {
  const { server } = await stores(t);
  const settings = server.settings;
  const stop = new AbortController(), sleeping = Promise.withResolvers(), wake = Promise.withResolvers();
  await writeLearningJudge(settings, { judged: false, relay: true });
  let now = 0;
  const check = await connectorResultCheckOf(settings, undefined, { now: () => now, sleep: () => { sleeping.resolve(); return wake.promise; } });
  const job = check(RESULT, stop.signal);
  try {
    await sleeping.promise;
    const [{ key, value }] = await resultRows(settings);
    const other = { ...value, ask: { ...value.ask, event_id: "res_other" } };
    if (replaced) await settings.put(key, other);
    stop.abort();
    let answer;
    job.then(value => { answer = value; });
    await until(() => answer, 3000, "abort interrupts the held poll");
    assert.deepEqual(answer, { verdict: "unjudged" });
    assert.deepEqual(await settings.get(key), replaced ? other : undefined);
  } finally {
    now = 30_001;
    wake.resolve();
    await job;
  }
});

test("deleting an active result row closes its host request on the next poll", async t => {
  const { server, runner } = await stores(t);
  const apart = await runner();
  const { settings } = server;
  let held;
  const hook = await hookServer(t, res => { held = res; });
  const relay = startLearningRelay({ settings, hook: { url: hook.url, secret: mintSecret() }, pollMs: 5 });
  await writeLearningJudge(settings, { judged: false, relay: true });
  const check = await connectorResultCheckOf(apart.settings, undefined, { pollMs: 5 });
  const job = check(RESULT);
  try {
    await until(() => held, 3000, "host took the result");
    const [{ key, value }] = await resultRows(settings);
    assert.ok(await settings.removeIf(key, value));
    assert.deepEqual(await job, { verdict: "unjudged" });
    await until(() => held.destroyed, 3000, "the deleted ask's HTTP request closed");
  } finally {
    await relay.close();
  }
});

test("stopping a result beside the server closes the direct host request", async t => {
  const { server, dir } = await stores(t);
  const stop = new AbortController();
  let held;
  const hook = await hookServer(t, res => { held = res; });
  t.after(besideLearningJudge(dir, { url: hook.url, secret: mintSecret() }));
  await writeLearningJudge(server.settings, { judged: false, relay: true });
  const check = await connectorResultCheckOf(server.settings, dir);
  const job = check(RESULT, stop.signal);
  try {
    await until(() => held, 3000, "the direct check reached the host");
    stop.abort();
    await until(() => held.destroyed, 3000, "the direct request closed");
    assert.deepEqual(await job, { verdict: "unjudged" });
  } finally {
    if (held && !held.destroyed) answerWith(200, { verdict: "allow" })(held);
  }
});

test("a result that cannot be read back after the take ends unjudged without a host send", async t => {
  const { server, runner } = await stores(t);
  const apart = await runner();
  const { settings } = server;
  const hook = await hookServer(t, answerWith(200, { verdict: "allow" }));
  const relay = startLearningRelay({ settings: { ...settings, get: async () => { throw Error("read failed"); } },
    hook: { url: hook.url, secret: mintSecret() }, pollMs: 5 });
  await writeLearningJudge(settings, { judged: false, relay: true });
  const stop = new AbortController();
  const check = await connectorResultCheckOf(apart.settings, undefined, { pollMs: 5 });
  let answer;
  const job = check(RESULT, stop.signal).then(value => { answer = value; });
  try {
    await until(() => answer, 3000, "an unreadable take returns its slot");
    assert.deepEqual(answer, { verdict: "unjudged" });
    assert.equal(hook.got.length, 0);
    assert.equal((await resultRows(settings)).length, 0);
  } finally {
    stop.abort();
    await job;
    await relay.close();
  }
});

test("a take that wins the cancellation comparison is marked and a concurrent answer is discarded", async t => {
  const { server } = await stores(t);
  const { settings } = server;
  const stop = new AbortController(), waiting = Promise.withResolvers();
  await writeLearningJudge(settings, { judged: false, relay: true });
  const transitions = [];
  const check = await connectorResultCheckOf({ ...settings,
    async removeIf(key, row) {
      transitions.push(row.state);
      if (row.state === "asked") await settings.replaceIf(key, row, { ...row, state: "taken" });
      return settings.removeIf(key, row);
    },
    async replaceIf(key, row, next) {
      transitions.push(next.state);
      await settings.replaceIf(key, row, { ...row, state: "answered", verdict: { keep: true }, answeredAt: Date.now() });
      return settings.replaceIf(key, row, next);
    },
  }, undefined, { sleep: () => { waiting.resolve(); return new Promise(() => {}); } });
  const job = check(RESULT, stop.signal);
  await waiting.promise;
  stop.abort();
  assert.deepEqual(await job, { verdict: "unjudged" });
  assert.deepEqual(transitions, ["asked", "cancelled", "answered"]);
  assert.equal((await resultRows(settings)).length, 0);
});

test("stopping a result leaves a GitHub ask alone even under the result key with the same event and deadline", async t => {
  const { server: { settings } } = await stores(t);
  const stop = new AbortController();
  const github = { kind: "github_token", agent_id: "agent-1", run_id: "run-1", labels: {}, event_id: "shared" };
  const key = LEARNING_ASK_PREFIX + github.event_id;
  const verdict = { keep: true, sealed_token: "sealed", expires_at: 5000 };
  const writes = [];
  const tracked = {
    ...settings,
    replaceIf(k, row, next) { writes.push([k, next.state]); return settings.replaceIf(k, row, next); },
    removeIf(k, row) { writes.push([k, "removed"]); return settings.removeIf(k, row); },
  };
  const now = () => 1;
  const answerGithub = async () => {
    const live = await settings.get(key);
    const taken = { ...live, state: "taken" };
    const stopResult = async () => {
      // A replacement owns this take before the waiting result stops.
      const [{ key: resultKey }] = await resultRows(settings);
      await settings.put(resultKey, taken);
      stop.abort();
    };
    const result = await askThroughStore(tracked, { ...RESULT, event_id: github.event_id }, live.until, { now, sleep: stopResult }, stop.signal);
    assert.deepEqual(result, { unjudged: "the result check stopped" });
    assert.deepEqual((await resultRows(settings)).map(row => row.value), [taken]);
    assert.deepEqual(writes, []);
    assert.deepEqual(await settings.get(key), live);
    await settings.put(key, { ...live, state: "answered", verdict, answeredAt: now() });
  };
  const answer = await askThroughStore(tracked, github, 1000, { now, sleep: answerGithub }, stop.signal);
  assert.deepEqual(answer, verdict);
  assert.deepEqual(writes, [[key, "removed"]]);
});

for (const state of ["taken", "answered"]) test("a result poll neither accepts nor removes a replacement " + state + " row", async t => {
  const { server } = await stores(t);
  const { settings } = server;
  await writeLearningJudge(settings, { judged: false, relay: true });
  let now = 0, replacement;
  const check = await connectorResultCheckOf(settings, undefined, {
    now: () => now,
    async sleep() {
      const [{ key, value }] = await resultRows(settings);
      replacement = { ...value, state, ask: { ...value.ask, event_id: "res_other" }, verdict: { keep: true }, answeredAt: now };
      await settings.put(key, replacement);
      now = 30_000;
    },
  });
  assert.deepEqual(await check(RESULT), { verdict: "unjudged" });
  const rows = await resultRows(settings);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].value, replacement);
});

for (const route of ["direct", "relay", "older relay", "child"]) test(`result check through ${route} logs only known numbers for a 503`, { timeout: 30_000 }, async t => {
  const { guardResult } = await import("../dist/result-guard.js");
  const { server, runner, dir } = await stores(t);
  const hook = await hookServer(t, answerWith(503, "https://private.example/PLANTED"));
  const target = { url: hook.url, secret: mintSecret() };
  await writeLearningJudge(server.settings, { judged: false, relay: true });
  const apart = await runner();
  if (route === "direct" || route === "child") t.after(besideLearningJudge(dir, target));
  else {
    const settings = server.settings;
    const relay = startLearningRelay({ hook: target, pollMs: 10, settings: {
      ...settings, replaceIf(key, old, next) {
        if (route === "older relay" && next.state === "answered") next = { ...next, verdict: { unjudged: next.verdict.unjudged } };
        return settings.replaceIf(key, old, next);
      },
    } });
    t.after(() => relay.close());
  }
  const check = await connectorResultCheckOf(apart.settings, dir, { pollMs: 10 });
  const ask = { surface: "web", tool: "web_fetch", runId: "run", agentId: "agent", text: "RESULT-A" };
  let line;
  if (route === "child") {
    const { spawn } = await import("node:child_process");
    const { Channel } = await import("../dist/runner/run-channel.js");
    const { checkedResultOf } = await import("../dist/runner/run-child-host.js");
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
      import { Socket } from "node:net";
      import { Channel } from "./dist/runner/run-channel.js";
      import { childDeps } from "./dist/runner/run-child-deps.js";
      import { guardResult } from "./dist/result-guard.js";
      const channel = new Channel(new Socket({ fd: 4, readable: true, writable: true }));
      channel.expose("loop", async (_, [ask]) => {
        const init = { claim: { runId: ask.runId, epoch: 1 }, resultCheck: true, signal: new AbortController().signal };
        const deps = childDeps(init, {}, {}, {}, channel);
        let line;
        await guardResult(ask, { mode: "gate", check: deps.resultCheck, log: value => line = value });
        return line;
      });
    `], { stdio: ["ignore", "ignore", "inherit", "ignore", "pipe"] });
    t.after(() => { child.kill(); });
    const channel = new Channel(child.stdio[4]);
    channel.expose("runner", (method, [page, signal]) => {
      assert.equal(method, "resultCheck");
      return check(checkedResultOf(page, { agentId: ask.agentId, labels: {} }, ask.runId), signal);
    });
    line = await channel.call("loop", "start", [ask]);
  } else {
    const result = await guardResult(ask, { mode: "gate", check, log: value => line = value });
    assert.equal(result.harm.verdict, "unjudged");
    assert.equal(result.action, "withhold");
  }
  assert.equal(hook.got.length, 1);
  assert.doesNotMatch(line, /private|PLANTED|RESULT-A|page_status|page_tries/);
  assert.match(line, / no_answer_from=host\b/);
  assert.match(line, / host_tries=1\b/);
  if (route === "older relay") assert.doesNotMatch(line, /host_status/);
  else assert.match(line, / host_status=503\b/);
});
