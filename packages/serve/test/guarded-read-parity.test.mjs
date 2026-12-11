import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { reply, result, world } from "./fixtures/guarded-read-trace.mjs";

const { readFeed } = await import("../dist/feed/fetch.js");
const { readCalendar, forgetCalendarsForTests, staleCalendarsForTests } = await import("../dist/calendar/fetch.js");
const root = "https://a.example";
const other = "https://b.example";
const publicA = "93.184.216.34";
const publicB = "93.184.216.35";
const inside = "10.0.0.5"; // key-gate: denylist an address the injected resolver returns to the guard
const local = "http://127.0.0.1:18555/read"; // key-gate: loopback-rule an intercepted local calendar/feed URL
const etag = '"first"';
const modified = "Mon, 01 Jun 2026 00:00:00 GMT";
const validators = { etag, modified };
const answers = { etag, "last-modified": modified };
const names = { "a.example": [publicA], "b.example": [publicB] };
const icsStart = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nX-WR-CALNAME:Fixture\r\n";
const icsEnd = "END:VCALENDAR\r\n";
const ok = reply({ chunks: [Buffer.from(icsStart + icsEnd)], headers: answers });
const moved = (location, status = 302) => reply({ status, headers: { location } });
const read = {
  feed: (url, net, reach, stop) => readFeed(url, validators, { network: net, reach, signal: stop }),
  calendar: (url, net, reach, stop) => readCalendar(url, reach, net, stop),
};
const sendFields = (sent) => sent.map(([, transport, url, address]) => [transport, url, address]);
const checks = (events) => events.filter(([kind]) => kind === "check").map(([, url]) => url);
const labels = (events) => events.map(([kind]) => kind);
const sentValidators = (sent) => sent.map(([, , url, , , , , headers]) => [url, headers["if-none-match"], headers["if-modified-since"]]);
const measure = (label, state, readOnce) => result(label, state.events, readOnce);

for (const [kind, fetchOne] of Object.entries(read)) {
  test(`${kind}: every hop uses its newly approved address in dial and fallback`, async (t) => {
    for (const fallback of [false, true]) await t.test(fallback ? "fallback" : "dial", async (t) => {
      forgetCalendarsForTests();
      const addresses = [publicA, publicB];
      const state = world(t, { fallback, names: { ...names, "a.example": () => [addresses.shift()] },
        replies: { [`${root}/start`]: moved("/next"), [`${root}/next`]: moved(`${other}/body`), [`${other}/body`]: ok } });
      const via = fallback ? "fetch" : "dial";
      await measure(`${kind} ${via}`, state, fetchOne(`${root}/start`, state.network, {}));
      assert.deepEqual(sendFields(state.sends()), [[via, `${root}/start`, publicA], [via, `${root}/next`, publicB], [via, `${other}/body`, publicB]]);
      assert.deepEqual(checks(state.events), [`${root}/start`, `${root}/next`, `${other}/body`]);
      assert.deepEqual(new Set(state.sends().map((send) => send[5])), new Set([1]), "one signal for every request");
      const firstHop = labels(state.events).slice(0, labels(state.events).indexOf("check", 1));
      const cancel = firstHop.indexOf("cancel response"), location = firstHop.indexOf("location");
      assert.ok(cancel >= 0 && location >= 0 && (kind === "feed" ? cancel < location : location < cancel));
      if (kind === "feed") assert.deepEqual(sentValidators(state.sends()), [`${root}/start`, `${root}/next`, `${other}/body`].map((url) => [url, etag, modified]));
    });
  });

  test(`${kind}: an initial or later refusal sends nothing to that hop`, async (t) => {
    forgetCalendarsForTests();
    const refused = `${other}/refused`;
    const state = world(t, { names: { ...names, "b.example": [publicB, inside] }, replies: { [`${root}/start`]: moved(refused) } });
    await assert.rejects(measure(`${kind} initial mixed answers`, state, fetchOne(refused, state.network, {})), /private/);
    assert.deepEqual(state.sends(), []);
    await assert.rejects(measure(`${kind} later mixed answers`, state, fetchOne(`${root}/start`, state.network, {})), /private/);
    assert.deepEqual(checks(state.events), [refused, `${root}/start`, refused]);
    assert.deepEqual(sendFields(state.sends()), [["dial", `${root}/start`, publicA]], "a refused redirect never reaches the transport");
    await assert.rejects(measure(`${kind} unresolved`, state, fetchOne("https://missing.example/feed", state.network, {})), /resolve/);
    assert.deepEqual(sendFields(state.sends()), [["dial", `${root}/start`, publicA]]);
  });

  test(`${kind}: only an approved local URL dials as written`, async (t) => {
    forgetCalendarsForTests();
    const state = world(t, { replies: { [local]: ok } });
    await assert.rejects(measure(`${kind} hosted loopback`, state, fetchOne(local, state.network, {})), /private/);
    await assert.rejects(measure(`${kind} own port`, state, fetchOne(local, state.network, { loopback: true, own: [local] })), /private/);
    await measure(`${kind} allowed loopback`, state, fetchOne(local, state.network, { loopback: true }));
    assert.deepEqual(sendFields(state.sends()), [["as written", local, null]]);
  });

  test(`${kind}: redirect status and Location handling stay with the caller`, async (t) => {
    forgetCalendarsForTests();
    const state = world(t, { names, replies: { [`${root}/choice`]: moved("/body", 300), [`${root}/body`]: ok,
      [`${root}/missing`]: reply({ status: 302 }), [`${root}/invalid`]: moved("https://[invalid") } });
    const status = measure(`${kind} status 300`, state, fetchOne(`${root}/choice`, state.network, {}));
    if (kind === "feed") assert.deepEqual(await status, { status: 300 });
    else assert.equal((await status).name, "Fixture");
    const missing = measure(`${kind} no Location`, state, fetchOne(`${root}/missing`, state.network, {}));
    if (kind === "feed") assert.deepEqual(await missing, { status: 302 });
    else await assert.rejects(missing, /answered 302/);
    await assert.rejects(measure(`${kind} malformed Location`, state, fetchOne(`${root}/invalid`, state.network, {})), /redirected/);
  });

  test(`${kind}: five follows are allowed and the sixth redirect target is unchecked`, async (t) => {
    forgetCalendarsForTests();
    const replies = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`${root}/${i}`, i < 5 ? moved(`/${i + 1}`) : ok]));
    const state = world(t, { names, replies });
    await measure(`${kind} at redirect limit`, state, fetchOne(`${root}/0`, state.network, {}));
    replies[`${root}/5`] = moved("/6");
    forgetCalendarsForTests();
    state.events.length = 0;
    await assert.rejects(measure(`${kind} over redirect limit`, state, fetchOne(`${root}/0`, state.network, {})), /more than 5/);
    assert.deepEqual(checks(state.events), Array.from({ length: 6 }, (_, i) => `${root}/${i}`));
    assert.equal(state.sends().length, 6);
  });

  for (const stage of ["lookup", "redirected dial", "body", "caller abort"]) test(`${kind}: one deadline covers ${stage}`, async (t) => {
    forgetCalendarsForTests();
    const time = new AbortController();
    const stop = new AbortController();
    const timers = [];
    t.mock.method(AbortSignal, "timeout", (ms) => { timers.push(ms); return time.signal; });
    const barrier = Promise.withResolvers();
    const dns = Promise.withResolvers();
    const onAbort = (signal, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      barrier.resolve(signal);
    };
    const final = stage === "redirected dial" ? ({ signal }) => new Promise((_, reject) => onAbort(signal, reject))
      : reply({ failed: (body, signal) => onAbort(signal, (reason) => body.error(reason)) });
    const state = world(t, { names: stage === "lookup" ? { ...names, "b.example": () => { barrier.resolve(); return dns.promise; } } : names,
      replies: { [`${root}/start`]: moved(`${other}/body`), [`${other}/body`]: final } });
    const pending = measure(`${kind} deadline at ${stage}`, state, fetchOne(`${root}/start`, state.network, {}, stop.signal));
    const failed = assert.rejects(pending, stage === "caller abort" && kind === "calendar" ? /The read was stopped/ : /within 20 s/);
    const signal = await barrier.promise;
    assert.deepEqual(timers, [20_000], "the redirect did not restart the deadline");
    if (stage === "caller abort") stop.abort(new DOMException("fixture stop", "AbortError"));
    else time.abort(new DOMException("fixture deadline", "TimeoutError"));
    if (signal) assert.equal(signal.aborted, true, "the in-flight transport sees the abort");
    await failed;
    if (stage === "lookup") {
      dns.resolve([publicB]);
      await turn();
      assert.deepEqual(sendFields(state.sends()), [["dial", `${root}/start`, publicA]], "an aborted approval cannot dial even after DNS answers");
    }
  });

  test(`${kind}: exact byte limit succeeds and one extra byte cancels`, async (t) => {
    forgetCalendarsForTests();
    const limit = (kind === "feed" ? 5 : 10) * 1024 * 1024;
    const prefix = Buffer.from(`${icsStart}X-PADDING:`), suffix = Buffer.from(`\r\n${icsEnd}`);
    const bytes = Buffer.concat([prefix, Buffer.alloc(limit - prefix.length - suffix.length, 97), suffix]);
    const state = world(t, { names, replies: { [`${root}/exact`]: reply({ chunks: [bytes] }),
      [`${root}/long`]: reply({ chunks: [bytes, Buffer.alloc(1), Buffer.alloc(1)] }) } });
    const exact = await measure(`${kind} exact limit`, state, fetchOne(`${root}/exact`, state.network, {}));
    if (kind === "feed") assert.equal(Buffer.byteLength(exact.body), limit);
    else assert.equal(exact.name, "Fixture");
    state.events.length = 0;
    await assert.rejects(measure(`${kind} one byte over`, state, fetchOne(`${root}/long`, state.network, {})), /more than|over/);
    assert.deepEqual(state.events.filter(([event]) => event === "pull"), [["pull", 0], ["pull", 1]]);
    assert.equal(labels(state.events).filter((event) => event === "cancel source").length, 1);
  });
}

test("feed returns a bare 304 and honors the body's declared charset", async (t) => {
  const state = world(t, { names, replies: { [`${root}/not-modified`]: reply({ status: 304, headers: answers }),
    [`${root}/text`]: reply({ chunks: [new Uint8Array([0x80])], headers: { "content-type": "text/plain; charset=windows-1252" } }) } });
  assert.deepEqual(await measure("feed unchanged", state, read.feed(`${root}/not-modified`, state.network, {})), { status: 304 });
  assert.equal((await measure("feed declared charset", state, read.feed(`${root}/text`, state.network, {}))).body, "€");
});

test("calendar only revalidates the saved final URL and rejects a foreign 304", async (t) => {
  forgetCalendarsForTests();
  let next = `${root}/body`;
  const same = (init, events) => new Headers(init.headers).has("if-none-match") ? reply({ status: 304 })(init, events) : ok(init, events);
  const state = world(t, { names, replies: { [`${root}/saved`]: (...args) => moved(next)(...args), [`${root}/body`]: same,
    [`${root}/changed`]: ok, [`${other}/foreign`]: reply({ status: 304 }) } });
  const load = (label) => measure(label, state, readCalendar(`${root}/saved`, {}, state.network));
  const first = await load("calendar fills its cache");
  assert.equal(await load("calendar fresh cache"), first);
  assert.equal(state.sends().length, 2);
  staleCalendarsForTests();
  assert.equal(await load("calendar revalidates at the same URL"), first);
  assert.deepEqual(sentValidators(state.sends().slice(-2)), [[`${root}/saved`, undefined, undefined], [`${root}/body`, etag, modified]]);
  staleCalendarsForTests();
  next = `${root}/changed`;
  assert.notEqual(await load("calendar moved to another path"), first);
  assert.deepEqual(sentValidators(state.sends().slice(-2)), [[`${root}/saved`, undefined, undefined], [`${root}/changed`, undefined, undefined]]);
  staleCalendarsForTests();
  next = `${other}/foreign`;
  await assert.rejects(load("calendar foreign 304"), /answered 304/);
  assert.deepEqual(sentValidators(state.sends().slice(-2)), [[`${root}/saved`, undefined, undefined], [`${other}/foreign`, undefined, undefined]]);
});

test("calendar accepts 304 at the saved body URL even without validator fields", async (t) => {
  forgetCalendarsForTests();
  const url = `${root}/without-validator`;
  const replies = { [url]: reply({ chunks: [Buffer.from(icsStart + icsEnd)] }) };
  const state = world(t, { names, replies });
  const load = (label) => measure(label, state, readCalendar(url, {}, state.network));
  const first = await load("calendar stores a body without validators");
  replies[url] = reply({ status: 304 });
  staleCalendarsForTests();
  assert.equal(await load("calendar 304 without validators"), first);
  assert.deepEqual(sentValidators(state.sends()).at(-1), [url, undefined, undefined]);
});
