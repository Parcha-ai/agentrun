// A Codex TUI attached to a run whose computer was kept for its claim, or replaced, is told so once (codex-run-front.ts
// RunFrontOptions.notice): a `warning` on its thread right after the answer that opened it, or when the words come once a
// thread is open. Never a second time, to that client or another, and none at all with no words.
import assert from "node:assert/strict";
import { test } from "node:test";
import { WebSocket } from "ws";
import { onceNotice, startRunFront } from "../dist/runner/codex-run-front.js";

const KEPT = "The sandbox is ready: Linux (amd64), from Daytona. It's the same sandbox, as the wait left it.";

/** A front on a session that answers a thread's start or resume with thread th-1 (`more` in it), and every other request
 *  empty. */
async function front(t, notice, { more, ...options } = {}) {
  const opened = await startRunFront({
    session: {
      attach: (client) => ({
        receive: (m) => client.send({ id: m.id, result: m.method === "thread/resume" || m.method === "thread/start" ? { thread: { id: "th-1", cwd: "/workspace", ...more } } : {} }),
        close: () => {},
      }),
    },
    door: { submit: async () => {}, interrupt: async () => {} },
    listen: { bind: "127.0.0.1" },
    redact: (text) => text,
    ...(notice ? { notice } : {}),
    ...options,
  });
  t.after(() => opened.close());
  return opened;
}

/** A client of `opened`: what it got, and its requests. */
async function client(t, opened) {
  const ws = new WebSocket(`ws://127.0.0.1:${opened.port}`, { headers: { authorization: `Bearer ${opened.token}` } });
  t.after(() => ws.terminate());
  await new Promise((resolve, reject) => (ws.once("open", resolve), ws.once("error", reject)));
  const got = [];
  ws.on("message", (raw) => got.push(JSON.parse(String(raw))));
  let next = 0;
  const ask = async (method) => {
    const id = `c${++next}`;
    ws.send(JSON.stringify({ id, method, params: {} }));
    await until(() => got.some((one) => one.id === id), `${method} answered`);
    // Whatever the front sends right after the answer has reached the client too.
    await new Promise((resolve) => setTimeout(resolve, 50));
  };
  return { ws, got, ask, warnings: () => got.filter((one) => one.method === "warning") };
}

const until = async (check, what, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

test("a TUI attached after its claim took the kept computer back is told so once, on its thread, right after the answer that opened it; never again, to it or another client", async (t) => {
  const line = onceNotice();
  line.say(KEPT);
  const opened = await front(t, line.notice);
  line.bind(opened);
  const first = await client(t, opened);
  await first.ask("thread/resume");
  const at = first.got.findIndex((one) => one.method === "warning");
  assert.ok(at > 0 && first.got[at - 1].result?.thread?.id === "th-1", `the warning follows the thread's answer: ${JSON.stringify(first.got)}`);
  assert.deepEqual(first.warnings().map((one) => one.params), [{ threadId: "th-1", message: KEPT }]);
  assert.equal(line.notice.words(), undefined, "told");
  await first.ask("thread/resume");
  opened.tell();
  const second = await client(t, opened);
  await second.ask("thread/resume");
  assert.equal(first.warnings().length, 1, "told once");
  assert.deepEqual(second.warnings(), [], "a later client is not told again");
});

test("words that come once a client's thread is open (the computer connected after the attach) are told it then, once", async (t) => {
  const line = onceNotice();
  const opened = await front(t, line.notice);
  line.bind(opened);
  const tui = await client(t, opened);
  await tui.ask("thread/start");
  assert.deepEqual(tui.warnings(), [], "nothing to say yet");
  line.say(KEPT);
  await until(() => tui.warnings().length === 1, "told when the words came");
  opened.tell();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(tui.warnings().map((one) => one.params.message), [KEPT], "once");
});

test("a front with no notice, or none to say, tells a client nothing", async (t) => {
  for (const notice of [undefined, onceNotice().notice]) {
    const opened = await front(t, notice);
    const tui = await client(t, opened);
    await tui.ask("thread/resume");
    opened.tell();
    assert.deepEqual(tui.warnings(), []);
  }
});

// The claim's notice (cli-run-spec.ts computerLine) outlives each front: a pass opened again (a session reopened after a
// fault) opens a new front with the same notice, and a client of it is never told again.
test("the notice is told once per claim across its fronts: a client of the front a later pass opens is not told again", async (t) => {
  const line = onceNotice();
  line.say(KEPT);
  const first = await front(t, line.notice);
  line.bind(first);
  const tui = await client(t, first);
  await tui.ask("thread/resume");
  assert.equal(tui.warnings().length, 1);
  await first.close();
  line.bind(undefined);
  const again = await front(t, line.notice);
  line.bind(again);
  line.say(KEPT);
  const back = await client(t, again);
  await back.ask("thread/resume");
  assert.deepEqual(back.warnings(), [], "told once in the claim");
});

// A thread too large to redact at once goes out in its turn, off the event loop (run-front-queue.ts), and the notice waits
// behind it: it counts as told once it was sent, never once it was taken.
for (const [name, leaves] of [["the first client goes meanwhile: the next one is told", true], ["both stay: the first alone is told", false]]) {
  test(`a notice that waits behind a large thread, ${name}, once`, async (t) => {
    const line = onceNotice();
    line.say(KEPT);
    let release;
    const cut = new Promise((resolve) => (release = resolve));
    const opened = await front(t, line.notice, { more: { preview: "word ".repeat(5_000) }, ahead: async (make) => (await cut, make((text) => text)) });
    line.bind(opened);
    const [first, second] = [await client(t, opened), await client(t, opened)];
    const asks = [first.ask("thread/resume")];
    await new Promise((resolve) => setTimeout(resolve, 50));
    asks.push(second.ask("thread/resume"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(line.notice.words(), KEPT, "taken into a queue is not told");
    if (leaves) {
      asks.shift().catch(() => {});
      first.ws.terminate();
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(line.notice.words(), KEPT, "nor when its client went");
    }
    release();
    await Promise.all(asks);
    const [told, other] = leaves ? [second, first] : [first, second];
    await until(() => told.warnings().length === 1, "told");
    assert.ok(told.got.findIndex((one) => one.method === "warning") > told.got.findIndex((one) => one.result?.thread), "after its thread");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual([told.warnings().length, other.warnings().length], [1, 0]);
    assert.equal(line.notice.words(), undefined);
  });
}

test("front.say tells every joined Codex client once, each client that joins later once, and ignores a second call", async (t) => {
  const WAITS = "A message that connects a tool server waits. It runs, with everything sent after it, once every terminal on this run is closed.";
  const opened = await front(t);
  const first = await client(t, opened);
  const second = await client(t, opened);
  await first.ask("thread/resume");
  await second.ask("thread/start");
  opened.say(WAITS);
  opened.say("A second notice that must not go out.");
  await until(() => first.warnings().length === 1 && second.warnings().length === 1, "both joined clients told");
  const third = await client(t, opened);
  await third.ask("thread/resume");
  await first.ask("thread/resume");
  for (const one of [first, second, third]) {
    assert.deepEqual(one.warnings().map((m) => m.params), [{ threadId: "th-1", message: WAITS }]);
  }
});

test("front.say on a Claude Code front forwards a kept notice to every joined and later-joining client once", async (t) => {
  const WAITS = "A message that connects a tool server waits. It runs, with everything sent after it, once every terminal on this run is closed.";
  const clients = new Set();
  let kept;
  const opened = await startRunFront({
    session: {
      attach: (c) => {
        clients.add(c);
        c.send({ history: [], open: false });
        if (kept) c.send({ message: kept });
        return { receive: () => {}, close: () => clients.delete(c) };
      },
      said: (words, options) => {
        if (options?.keep && kept) return;
        const message = { type: "system", subtype: "informational", level: "notice", content: words, uuid: "n-1", session_id: "s-1" };
        if (options?.keep) kept = message;
        for (const c of clients) c.send({ message });
      },
    },
    door: { submit: async () => {}, interrupt: async () => {} },
    listen: { bind: "127.0.0.1" },
    redact: (text) => text,
    screen: "claude",
  });
  t.after(() => opened.close());
  const joinClaude = async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${opened.port}`, { headers: { authorization: `Bearer ${opened.token}` } });
    t.after(() => ws.terminate());
    const got = [];
    ws.on("message", (raw) => got.push(JSON.parse(String(raw))));
    await new Promise((resolve, reject) => (ws.once("open", resolve), ws.once("error", reject)));
    await until(() => got.some((f) => Array.isArray(f.history)), "history");
    return { got, notices: () => got.map((f) => f.message).filter((m) => m?.type === "system" && m?.subtype === "informational").map((m) => [m.level, m.content]) };
  };
  const first = await joinClaude();
  opened.say(WAITS);
  opened.say("A second notice that must not go out.");
  await until(() => first.notices().length === 1, "first client told");
  const later = await joinClaude();
  await until(() => later.notices().length === 1, "later client told");
  await new Promise((resolve) => setTimeout(resolve, 50));
  for (const one of [first, later]) {
    assert.deepEqual(one.notices(), [["notice", WAITS]]);
  }
});
