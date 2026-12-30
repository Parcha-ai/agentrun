// The raw-CDP driver's scroll, wait and back over the fake page (fixtures/fake-ax-page.mjs), and what an actions-only
// browser's calls answer: the wait's limits, a wait ended by a stop and by a person's take-over, and no word of code.
import assert from "node:assert/strict";
import test from "node:test";
import { createDrivingGates } from "../dist/core/driving.js";
import { drivingGuarded } from "../dist/core/driving-guard.js";
import { cdpDriver, CDP_CODE_REFUSED } from "../dist/driver/cdp.js";
import { createRepeatGuard, pageTools } from "../dist/index.js";
import { fakeAxPage } from "./fixtures/fake-ax-page.mjs";
import { callOf, portOf } from "./fixtures/page-call.mjs";

async function open(t) {
  const page = await fakeAxPage();
  const driver = await cdpDriver()({ sdkCdpUrl: page.url });
  t.after(async () => { await driver.close(); await page.close(); });
  return { page, driver, run: (...actions) => driver.run({ actions }), sent: (method) => page.calls.filter((c) => c.method === method) };
}
const answerOf = (out) => JSON.parse(out.content[0].text);

test("scroll needs no snapshot, sends no mouse event, and says where it ended and whether the page grew", async (t) => {
  const { page, run, sent } = await open(t);
  assert.equal(await run({ op: "scroll", to: "down" }), "[ok] scroll down -> the page is now 720 px down, 1480 px more below; the page did not grow");
  assert.equal(await run({ op: "scroll", to: "up" }), "[ok] scroll up -> the page is now at the top, 2200 px more below; the page did not grow");
  page.state.scroll.grows = 500;
  assert.equal(await run({ op: "scroll", to: "bottom" }), "[ok] scroll bottom -> the page is now 2200 px down, 500 px more below; the page grew by 500 px");
  page.state.scroll.grows = 0;
  assert.match(await run({ op: "scroll", to: "top", id: "" }), /^\[ok\] scroll top -> the page is now at the top/, "a blank id is none");
  assert.match(await run({ op: "scroll", to: "top" }), /the page did not move: it is at the top/);
  page.state.scroll = null;
  assert.equal(await run({ op: "scroll", to: "down" }), "[ok] scroll down -> nothing moved: nothing on this page scrolls");
  assert.equal(sent("Input.dispatchMouseEvent").length, 0);
});

for (const [how, late] of [["asks for more", { ask: 450, answer: 50, draw: 0 }], ["draws what it got", { ask: 0, answer: 50, draw: 500 }], ["is answered", { ask: 450, answer: 700, draw: 0 }], ["asks, is answered and only then draws", { ask: 500, answer: 80, draw: 220 }], ["asks a server that takes 1.8 s", { ask: 500, answer: 1800, draw: 0 }]]) {
  test(`bottom says a page grew that ${how} later than the quiet after the scroll`, async (t) => {
    const { page, run } = await open(t);
    page.state.scroll.late = { ...late, grows: 1000 };
    assert.equal(await run({ op: "scroll", to: "bottom" }), "[ok] scroll bottom -> the page is now 2200 px down, 1000 px more below; the page grew by 1000 px");
  });
}

test("bottom says soon that a page which does not grow did not, and only bottom looks longer", async (t) => {
  const { page, run } = await open(t);
  const timed = async (to) => {
    page.state.scroll.top = 400;
    const from = Date.now();
    const said = await run({ op: "scroll", to });
    return { said, took: Date.now() - from };
  };
  const down = await timed("down");
  const bottom = await timed("bottom");
  t.diagnostic(`down ${down.took} ms, bottom ${bottom.took} ms`);
  assert.match(bottom.said, /the page did not grow$/);
  assert.ok(bottom.took < down.took + 1_500, `down ${down.took} ms, bottom ${bottom.took} ms`);
});

test("scroll by id starts from that element and needs it in the latest snapshot", async (t) => {
  const { page, driver, run, sent } = await open(t);
  await assert.rejects(run({ op: "scroll", to: "down", id: "0-11" }), /No hydrated snapshot exists/);
  await driver.snapshot();
  page.state.scroll.panel = 'div "Results"';
  assert.equal(await run({ op: "scroll", to: "down", id: "0-11" }), '[ok] scroll down at [0-11] -> the panel (div "Results") is now 720 px down, 1480 px more below; the panel did not grow');
  assert.equal(sent("DOM.resolveNode").at(-1).params.backendNodeId, 11);
  await assert.rejects(run({ op: "scroll", to: "down", id: "0-99" }), /Snapshot ID "0-99" is stale/);
});

test("a wait over 30 seconds, waits that add up to more, a bad scroll and an unknown op are refused before any action runs, alone and through the driving guard", async (t) => {
  const { driver, run, sent } = await open(t);
  const goto = { op: "goto", url: "https://example.test/next" };
  const cases = [
    [[goto, { op: "wait", seconds: 31 }], /wait takes "seconds", a number up to 30, not 31\. Nothing was run/],
    [[goto, { op: "wait", seconds: "5" }], /wait takes "seconds", a number up to 30, not "5"/],
    [[goto, { op: "wait", seconds: 20 }, { op: "wait", seconds: 11 }], /One run call waits at most 30 seconds in all, and these actions wait 31\. Nothing was run/],
    [[goto, { op: "scroll", to: "left" }], /scroll takes "to": "down", "up", "top", "bottom", not "left"/],
    [[goto, { op: "drag", id: "0-11" }], /run takes the ops goto, click, hover, fill, type, press, select, scroll, wait and back, not "drag"/],
  ];
  for (const [actions, words] of cases) {
    await assert.rejects(run(...actions), words);
    const failure = answerOf(await drivingGuarded(pageTools(), createDrivingGates()).run({ actions }, portOf(driver), callOf()));
    assert.deepEqual([failure.code, failure.effect], ["refused", "none"]);
    assert.match(failure.message, words);
  }
  assert.equal(sent("Page.navigate").length, 0);
});

test("a wait says what changed meanwhile, and an id after a page that moved on during it is stale", async (t) => {
  const { page, driver, run } = await open(t);
  assert.equal(await run({ op: "wait", seconds: 0.1 }), "[ok] wait 0.1 s -> no change");
  await driver.snapshot();
  setTimeout(() => { page.state.doc += 1; }, 100);
  await assert.rejects(run({ op: "wait", seconds: 0.4 }, { op: "click", id: "0-11" }), /^Error: Snapshot ID "0-11" is stale/);
});

test("a stop ends a wait at once, and no action after it runs", async (t) => {
  const { driver, sent } = await open(t);
  for (const actions of [[{ op: "wait", seconds: 20 }], [{ op: "wait", seconds: 0 }, { op: "wait", seconds: 20 }, { op: "goto", url: "https://example.test/next" }]]) {
    const stop = new AbortController();
    const from = Date.now();
    setTimeout(() => stop.abort(new Error("stopped by the owner")), 300);
    const failure = answerOf(await drivingGuarded(pageTools(), createDrivingGates()).run({ actions }, portOf(driver), callOf({ signal: stop.signal })));
    assert.ok(Date.now() - from < 2_000, `${Date.now() - from} ms`);
    assert.equal(failure.code, "aborted", JSON.stringify(failure));
  }
  assert.equal(sent("Page.navigate").length, 0);
});

test("a person's take-over ends a wait within about a second, alone or in a batch, and their hold goes live", async (t) => {
  const { driver, sent } = await open(t);
  for (const [actions, words] of [
    [[{ op: "wait", seconds: 20 }], /The person took over this browser .* so the rest of it was not done\. /],
    [[{ op: "wait", seconds: 0 }, { op: "wait", seconds: 20 }, { op: "goto", url: "https://example.test/next" }], /so the rest of it was not done \(1 of the 3 actions ran\)/],
  ]) {
    const gates = createDrivingGates();
    const gate = gates("ar-run-1-1");
    let taken;
    let live;
    setTimeout(() => { taken = Date.now(); gate.take(undefined, () => { live = Date.now(); }); }, 300);
    const failure = answerOf(await drivingGuarded(pageTools(), gates).run({ actions }, portOf(driver), callOf()));
    assert.ok(live - taken < 1_500, `the person drives ${live - taken} ms after the take`);
    assert.equal(failure.code, "refused");
    assert.match(failure.message, words);
    gate.end();
  }
  assert.equal(sent("Page.navigate").length, 0, "nothing after the wait was sent");
});

test("back waits for the earlier page to commit, drops the ids, and checks an id after it when it runs", async (t) => {
  const { page, driver, run } = await open(t);
  await run({ op: "goto", url: "https://example.test/next" });
  assert.equal(await run({ op: "back" }), "[ok] back -> navigated to https://example.test/form");
  assert.equal(await driver.url(), "https://example.test/form");
  await run({ op: "goto", url: "https://example.test/next" });
  page.state.nodes = { 11: { role: "button", name: "Add", tag: "BUTTON", box: { x: 100, y: 200 } } };
  await driver.snapshot();
  await assert.rejects(run({ op: "back" }, { op: "click", id: "0-11" }), /^Error: Snapshot ID "0-11" is stale/);
  assert.equal(await driver.url(), "https://example.test/form", "the back ran");
});

test("back with no earlier page, or only the blank starting one, is refused and nothing is sent; a tab another opened gets that page's address", async (t) => {
  const { page, driver, run, sent } = await open(t);
  const none = "There is no earlier page in this tab, so back left the page where it is.";
  await assert.rejects(run({ op: "back" }), { message: none });
  page.state.history = { at: 1, entries: [{ id: 1, url: "about:blank" }, { id: 2, url: "https://example.test/form" }], commits: true };
  await assert.rejects(run({ op: "back" }), { message: none });
  await driver.snapshot();
  page.state.tabs.push({ targetId: "POPUP", url: "https://example.test/popup", openerId: "PAGE" });
  await run({ op: "click", id: "0-11" });
  await assert.rejects(run({ op: "back" }), { message: `${none} Another tab opened this one, from https://example.test/form: to return to that page, open it with a goto action.` });
  assert.equal(sent("Page.navigateToHistoryEntry").length, 0);
});

test("a stop during a back that does not commit drops the navigation", async (t) => {
  const { page, driver, run, sent } = await open(t);
  await run({ op: "goto", url: "https://example.test/next" });
  page.state.history.commits = false;
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 400);
  await assert.rejects(driver.run({ actions: [{ op: "back" }], signal: stop.signal }), { name: "AbortError" });
  assert.equal(sent("Page.stopLoading").length, 1);
  assert.equal(await driver.url(), "https://example.test/next");
});

test("a back whose page never moves is a timeout, never a success, whatever the tab's history says", async (t) => {
  const { page, run, sent } = await open(t);
  await run({ op: "goto", url: "https://example.test/next" });
  // Back's 30 seconds, in a fraction of one.
  const real = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => real(fn, ms > 20_000 ? 500 : ms, ...args));
  page.state.history.commits = false;
  await assert.rejects(run({ op: "back" }), { name: "TimeoutError", message: "back: https://example.test/form did not load within 30 s, so the page is where it was." });
  page.state.history.commits = "index";
  await assert.rejects(run({ op: "back" }), { name: "TimeoutError", message: "back: https://example.test/form did not load within 30 s, and the tab may show either page: take a snapshot before you act." });
  assert.equal(sent("Page.stopLoading").length, 2);
});

test("a back refused twice may be tried again once the page has moved; another action's refusals stand", () => {
  const guard = createRepeatGuard();
  const failure = { ok: false, code: "refused", retryable: false, effect: "none", message: "no" };
  const [back, click] = [{ actions: [{ op: "back" }] }, { actions: [{ op: "click", id: "0-1" }] }];
  for (const args of [back, back, click, click]) guard.note("run", args, failure);
  assert.ok(guard.check("run", back));
  guard.moved();
  assert.equal(guard.check("run", back), null);
  assert.ok(guard.check("run", click));
  // A run that may have acted counts as a move: its page's address can look the same once its query is scrubbed.
  const goto = { actions: [{ op: "goto", url: "https://example.test/list?page=2" }] };
  for (const [acted, clears] of [[null, true], [{ ...failure, code: "command_failed", effect: "partial" }, true], [failure, false]]) {
    for (const args of [back, back]) guard.note("run", args, failure);
    guard.note("run", goto, acted);
    assert.equal(guard.check("run", back) === null, clears, JSON.stringify(acted));
  }
  assert.ok(guard.check("run", click));
});

test("an actions-only browser's failures name actions, never code; code sent past the schema meets the driver's own refusal", async (t) => {
  const { page, driver } = await open(t);
  const tools = drivingGuarded(pageTools(), createDrivingGates());
  const port = portOf(driver);
  const run = async (args) => answerOf(await tools.run(args, port, callOf()));
  assert.equal((await run({})).message, 'run takes actions alone, for example {"actions":[{"op":"goto","url":"https://example.com"}]}');
  const file = { actions: [{ op: "goto", url: "file:///etc/passwd" }] };
  assert.match((await run(file)).message, /^Your browser action threw: goto takes an http or https URL/);
  assert.match((await run({ actions: [{ op: "wait", seconds: 0 }, ...file.actions] })).message, /^1 of the 2 actions ran, then this one failed: Your browser action threw: /);
  await run(file);
  assert.match((await run(file)).message, /use current IDs, change the actions or the URL/);
  const cut = { callId: "c0", codeSha: "", url: null, told: true };
  const { sha256Hex } = await import("../dist/index.js");
  const click = [{ op: "click", id: "0-11" }];
  const session = await port.session();
  port.session = async () => ({ ...session, interrupted: { ...cut, codeSha: sha256Hex(JSON.stringify(click)) } });
  assert.match((await run({ actions: click })).message, /These are the same actions, and they may already have taken effect/);
  port.session = async () => session;
  const coded = await run({ code: "return 'never-sent-7f3a'" });
  assert.deepEqual([coded.code, coded.message], ["refused", CDP_CODE_REFUSED]);
  assert.ok(!JSON.stringify(page.calls).includes("never-sent-7f3a"));
});

test("a driver that takes code is given no signal: its run's input is as it was", async () => {
  const inputs = [];
  const driver = { run: async (input) => { inputs.push(input); return "done"; }, url: async () => "https://example.test/form" };
  await drivingGuarded(pageTools(), createDrivingGates()).run({ actions: [{ op: "click", id: "1" }] }, portOf(driver), callOf({ actionsOnly: undefined, signal: new AbortController().signal }));
  assert.deepEqual(inputs, [{ actions: [{ op: "click", id: "1" }] }]);
});
