// Each sub-agent of a run has a tab of its own in the run's one browser session (BrowserExtensionOptions.caller): what one
// caller opens, reads, clicks, releases or loses is never another's. Against a fake Chrome with several tabs.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx, withAbortSignal } from "@earendil-works/chord/context";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createLiveView, liveViewProvider } from "@parcha/pi-browser/live-view";
import { FakeBackend } from "@parcha/pi-browser/testing";
import { createDrivingGates } from "../dist/core/driving.js";
import { fakeTabs } from "./fixtures/fake-tabs.mjs";
import { POLICY, tabsRun, until } from "./fixtures/tabs-run.mjs";
import { scratch } from "./fixtures/scratch.mjs";
import { connect } from "./fixtures/ws-client.mjs";

const HOME = "https://home.test/";
const A = "https://a.test/";
const B = "https://b.test/";
const PAGES = { lead: HOME, A, B };
const gotoStep = (url) => ({ actions: [{ op: "goto", url }] });

async function rig(t, { fake: given, backend = new FakeBackend(), wrap = (provider) => provider, ...options } = {}) {
  const fake = given ?? await fakeTabs();
  const provider = wrap(Object.assign(Object.create(backend.provider), { attach: async () => ({ sdkCdpUrl: fake.url }) }));
  const run = await tabsRun(t, { provider, ...options });
  t.after(async () => { await run.close(); if (!given) await fake.close_server(); });
  const goto = (who, url) => run.ok(who, "run", gotoStep(url));
  /** The address `who`'s next read is of: the answer's last, after any notice of an earlier page. */
  const at = async (who) => {
    const read = await run.ok(who, "browser_read", { what: "url" });
    return read.match(/https:\/\/[a-z.]+\.test\/[a-z]*|about:blank/g)?.at(-1) ?? read;
  };
  const sendId = async (who) => {
    const shot = await run.ok(who, "snapshot");
    const id = /\[([0-9]+-[0-9]+)\] button "Send"/.exec(shot)?.[1];
    assert.ok(id, `${who}'s snapshot shows the Send button: ${shot}`);
    return id;
  };
  const click = (who, id) => run.call(who, "run", { actions: [{ op: "click", id }] });
  const reads = async (...who) => { for (const one of who) assert.equal(await at(one), PAGES[one]); };
  return { ...run, fake, backend, goto, at, reads, sendId, click };
}

async function opened(t, who, options) {
  const run = await rig(t, options);
  for (const one of who) await run.goto(one, PAGES[one]);
  return run;
}

test("two sub-agents: what one opens is not what the other reads", async (t) => {
  const run = await opened(t, ["A", "B"]);
  await run.reads("A", "B");
  assert.equal(run.backend.tally().creates, 1, "one paid session for all of them");
});

test("two sub-agents: a click by a snapshot's id lands on the clicker's own page", async (t) => {
  const run = await rig(t);
  await run.goto("A", A);
  const idOfA = await run.sendId("A");
  await run.goto("B", B);
  await run.sendId("B");
  const out = await run.click("A", idOfA);
  assert.equal(out.isError, false, out.text);
  assert.deepEqual(run.fake.tabAt(A)?.clicks, [`Clicked on ${A}`]);
  assert.deepEqual(run.fake.tabAt(B)?.clicks, []);
});

test("a sub-agent first: the lead still has the browser's first tab, and no sub-agent has it", async (t) => {
  const run = await rig(t);
  const first = run.fake.state.tabs[0].targetId;
  await run.goto("A", A);
  await run.goto("lead", HOME);
  assert.equal(run.fake.tabAt(HOME)?.targetId, first);
  assert.notEqual(run.fake.tabAt(A)?.targetId, first);
  assert.equal(await run.at("A"), A);
});

test("a sub-agent's tab is a window of its own, the size of the browser's window", async (t) => {
  const run = await opened(t, ["lead", "A"]);
  const [made] = run.fake.calls.filter((c) => c.method === "Target.createTarget");
  assert.deepEqual(made.params, { url: "about:blank", newWindow: true, width: 1000, height: 700 });
});

for (const [name, tool, closed] of [
  ["a sub-agent's release closes its own tab alone: the other pages and the session stand", "browser_release", (run, answer) => {
    assert.match(answer, /tab/);
    assert.deepEqual(run.fake.addresses(), [B, HOME].sort());
  }],
  ["a sub-agent's relaunch gives it a new tab: the other pages and the session stand", "browser_relaunch", (run, _answer, old) => {
    assert.equal(run.fake.state.tabs.some((tab) => tab.targetId === old), false, "A's old tab is closed");
  }],
]) {
  test(name, async (t) => {
    const run = await opened(t, ["lead", "A", "B"]);
    const old = run.fake.tabAt(A).targetId;
    closed(run, await run.ok("A", tool), old);
    await run.reads("B", "lead");
    assert.equal(await run.at("A"), "about:blank", "A starts again on a blank tab of its own");
    assert.equal(run.backend.tally().releases, 0);
    assert.equal(run.backend.tally().creates, 1);
  });
}

test("a sub-agent's relaunch that asks for what only a new session has is refused, and changes nothing", async (t) => {
  const run = await opened(t, ["A"]);
  const out = await run.call("A", "browser_relaunch", { verified: true });
  assert.equal(out.isError, true, out.text);
  assert.match(out.text, /"code":"refused"/);
  assert.equal(await run.at("A"), A);
  assert.equal(run.backend.tally().creates, 1);
});

test("the lead's release still ends the session for every caller, and a sub-agent is told", async (t) => {
  const run = await opened(t, ["lead", "A"]);
  await run.ok("lead", "browser_release");
  // The browser of the next session is a new one.
  run.fake.close(run.fake.tabAt(A).targetId);
  const read = await run.ok("A", "snapshot");
  assert.match(read, new RegExp(`${A.replace(/\./g, "\\.")}`), "told what page it had");
  assert.equal(run.backend.tally().creates, 2);
});

test("a sub-agent ends: its tab and the ones its pages opened close, the lead's and the others' stand", async (t) => {
  const run = await opened(t, ["lead", "A", "B"]);
  run.fake.open("https://popup.test/", run.fake.tabAt(A).targetId);
  await run.ok("A", "snapshot");
  await run.browser.endCaller(run.root, "A", ctx);
  assert.deepEqual(run.fake.addresses(), [B, HOME].sort());
  await run.reads("lead", "B");
  assert.equal(run.backend.tally().releases, 0);
  const again = await run.ok("A", "browser_read", { what: "url" });
  assert.match(again, /tab was closed/);
  assert.match(again, /about:blank/);
  assert.doesNotMatch(await run.ok("A", "browser_read", { what: "url" }), /tab was closed/);
});

test("a sub-agent follows the tab its own page opened; the lead and the others do not", async (t) => {
  const run = await opened(t, ["lead", "A"]);
  run.fake.open("https://popup.test/", run.fake.tabAt(A).targetId);
  assert.match(await run.ok("lead", "snapshot"), /home\.test/);
  assert.equal(await run.at("lead"), HOME);
  assert.match(await run.ok("A", "snapshot"), /opened a new tab/);
  assert.equal(await run.at("A"), "https://popup.test/");
});

for (const [name, who, gone, seer, others] of [
  ["a sub-agent's tab is gone: it takes no other caller's tab", ["lead", "B", "A"], A, "A", ["B", "lead"]],
  ["the lead's tab is gone: it takes no sub-agent's tab", ["lead", "A"], HOME, "lead", ["A"]],
]) {
  test(name, async (t) => {
    const run = await opened(t, who);
    run.fake.close(run.fake.tabAt(gone).targetId);
    assert.match(await run.ok(seer, "snapshot"), /about:blank/);
    assert.equal(await run.at(seer), "about:blank");
    await run.reads(...others);
  });
}

const asked = [];
const refusing = { sends: { holds: true, admit: async (send) => { asked.push(send.host); return "No more sends in this run."; } } };
for (const [name, options, told] of [
  ["a send held back in the lead's tab is held back in a sub-agent's tab too, by one watch for the session", { extension: refusing }, (lead, sub) => {
    assert.match(lead.text, /No more sends/);
    assert.match(sub.text, /No more sends/);
    assert.deepEqual(asked, ["home.test", "a.test"]);
  }],
  ["a run that lets no request out holds a sub-agent's tab as it holds the lead's", { policy: { ...POLICY, actions: "deny" } }, (_lead, sub) => assert.equal(sub.isError, false, sub.text)],
]) {
  test(name, async (t) => {
    const run = await opened(t, ["lead"], options);
    const lead = await run.click("lead", await run.sendId("lead"));
    await run.goto("A", A);
    const sub = await run.click("A", await run.sendId("A"));
    told(lead, sub);
    assert.notEqual(run.fake.tabAt(A).targetId, run.fake.tabAt(HOME).targetId, "A has a tab of its own");
    assert.deepEqual(run.fake.state.failed.map((post) => post.page), [HOME, A]);
    assert.deepEqual(run.fake.state.sent, []);
  });
}

test("after the host is restarted on the same session, each caller is back on its own tab", async (t) => {
  const { first, again } = await restartable(t);
  for (const who of ["lead", "A", "B"]) await first.goto(who, PAGES[who]);
  const second = await again();
  await second.reads("B", "A", "lead");
});

test("a run without sub-agents is as it was: the browser's first tab, no tab opened or closed, one session", async (t) => {
  const run = await rig(t);
  const first = run.fake.state.tabs[0].targetId;
  await run.goto("lead", HOME);
  const id = await run.sendId("lead");
  await run.click("lead", id);
  assert.equal(await run.at("lead"), HOME);
  assert.equal(run.fake.tabAt(HOME).targetId, first);
  assert.equal(run.fake.calls.some((c) => c.method === "Target.createTarget" || c.method === "Target.closeTarget"), false);
  assert.equal(run.backend.tally().creates, 1);
  const [record] = (await run.state()).sessions;
  assert.equal("callers" in record, false);
  const released = JSON.parse(await run.ok("lead", "browser_release"));
  assert.deepEqual(Object.keys(released), ["ok", "released", "session_id"]);
});

function handoffs(finished = 0) {
  const asked = [];
  const handoff = { request: async (ask) => ({ interactionId: String(asked.push(ask)) }), outcome: async (id) => (Number(id) <= finished ? "done" : "pending") };
  return { asked, handoff, finish: () => { finished = asked.length; } };
}
const askFor = () => ({ request_id: randomUUID(), instruction: "Sign in.", completion_condition: "the account page shows" });

test("the live view shows the lead's tab, the asking sub-agent's while its hand-over holds the session, then the lead's again", async (t) => {
  const port = handoffs();
  const run = await watching(t, ["lead", "A"], { gates: createDrivingGates(), extension: { handoff: port.handoff } });
  assert.ok(await until(() => run.fake.screen() === HOME), `the lead's tab, though A's moved last: ${run.fake.screen()}`);
  await run.goto("B", B);
  assert.equal(run.fake.screen(), HOME);
  const waiting = run.call("A", "browser_request_handoff", askFor());
  assert.ok(await until(() => port.asked.length === 1 && run.fake.screen() === A), `the asker's tab: ${run.fake.screen()}`);
  port.finish();
  assert.equal((await waiting).isError, false);
  assert.ok(await until(() => run.fake.screen() === HOME), `the lead's again: ${run.fake.screen()}`);
});

test("after a person drove the browser, no caller's old snapshot id still acts, whoever is told first", async (t) => {
  const gates = createDrivingGates({ idleMs: 20 });
  const run = await opened(t, ["lead", "A"], { extension: { gates } });
  const id = await run.sendId("A");
  const [record] = (await run.state()).sessions;
  const gate = gates(record.tag);
  gate.setViewing(true);
  assert.equal(gate.input(), "driving");
  gate.setViewing(false);
  await new Promise((resolve) => setTimeout(resolve, 60));
  await run.ok("lead", "browser_read", { what: "url" });
  const out = await run.click("A", id);
  assert.equal(out.isError, true, out.text);
  assert.match(out.text, /stale_snapshot/);
  assert.deepEqual(run.fake.tabAt(A).clicks, []);
});

for (const [after, who, idleReleaseS] of [["a release", ["lead", "A", "B"], 0], ["an idle release", ["lead", "A"], 0.2]]) {
  test(`a session the provider keeps after ${after} is left with no sub-agent's tab`, async (t) => {
    const run = await opened(t, who, { backend: new FakeBackend({ caps: { fixedSession: true } }), policy: { ...POLICY, idleReleaseS } });
    if (!idleReleaseS) await run.browser.release(run.root, "close", ctx);
    else assert.ok(await until(() => run.fake.state.tabs.length === 1), `the lead's tab alone: ${run.fake.addresses()}`);
    assert.deepEqual(run.fake.addresses(), [HOME]);
  });
}

test("what one sub-agent repeated holds nothing back from another", async (t) => {
  const run = await opened(t, ["A", "B"]);
  let last = { isError: false, text: "" };
  for (let i = 0; i < 8 && !/already failed/.test(last.text); i += 1) last = await run.call("A", "run", { actions: [{ op: "click", id: "9-99" }] });
  assert.match(last.text, /already failed/, "A is stopped for repeating itself");
  const other = await run.call("B", "run", { actions: [{ op: "click", id: "9-99" }] });
  assert.doesNotMatch(other.text, /already failed/);
});

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Past the second in which a click or a key after the view changed tab is not sent. */
const pastChange = () => pause(1_100);
/** Long enough for a release that was asked for to reach the provider. */
const releaseTime = () => new Promise((resolve) => setTimeout(resolve, 300));

async function viewed(t, { gates = createDrivingGates({ idleMs: 1_000 }), extension = {} } = {}) {
  const view = createLiveView({ hostOrigin: "'self'", viewer: { html: "<!doctype html>", js: "", css: "" }, gates });
  t.after(() => view.close());
  const run = await rig(t, { wrap: (provider) => liveViewProvider(provider, view), extension: { gates, ...extension } });
  let tag = null;
  const session = async () => (tag ??= (await run.state()).sessions[0].tag);
  /** Watches as the recorder does, from the session's first call on. */
  const watch = async () => { await view.open(await session(), run.fake.url); const unwatch = view.watch(tag, { frame() {}, ended() {} }); t.after(() => unwatch?.()); };
  const screen = async (url) => assert.ok(await until(() => run.fake.screen() === url), `the view is of ${url}: ${run.fake.screen()}`);
  const stays = async (url) => { await new Promise((resolve) => setTimeout(resolve, 200)); assert.equal(run.fake.screen(), url); };
  const join = async () => {
    const at = new URL((await view.open(await session(), run.fake.url)).fullscreen);
    const joined = await connect(`ws://${at.host}${at.pathname}/ws`, { origin: at.origin });
    assert.equal(joined.status, 101);
    joined.ws.sendJson({ type: "hello", token: new URLSearchParams(at.hash.slice(1)).get("t") });
    await joined.ws.next();
    t.after(() => joined.ws.destroy());
    const type = async () => {
      const before = typed(run).length;
      joined.ws.sendJson({ type: "text", text: "x" });
      assert.ok(await until(() => typed(run).length === before + 1), "the person's keys reach the browser");
      return run.fake.state.tabs.find((tab) => tab.targetId === typed(run).at(-1).tab)?.url;
    };
    return { ws: joined.ws, type };
  };
  return { ...run, view, gates, watch, screen, stays, join, session };
}
const typed = (run) => run.fake.calls.filter((c) => c.method === "Input.insertText");

async function watching(t, who, options) {
  const run = await viewed(t, options);
  for (const one of who) await run.goto(one, PAGES[one]);
  await run.watch();
  await run.screen(PAGES[who[0]]);
  return run;
}

async function joinedOnA(t, options) {
  const run = await watching(t, ["A"], options);
  await run.goto("B", B);
  await run.goto("A", `${A}next`);
  await run.screen(`${A}next`);
  const person = await run.join();
  await pastChange();
  return { run, person };
}

test("only sub-agents browse: the view shows the sub-agent's tab that moved last", async (t) => {
  const run = await watching(t, ["A"]);
  await run.goto("B", B);
  await run.screen(B);
  await run.goto("A", `${A}next`);
  await run.screen(`${A}next`);
});

test("the lead opens its first page: the view shows the lead's tab from then on", async (t) => {
  const run = await watching(t, ["A"]);
  await run.goto("lead", HOME);
  await run.screen(HOME);
  await run.goto("B", B);
  await run.stays(HOME);
  await run.goto("lead", "about:blank");
  await run.goto("A", `${A}next`);
  await run.stays("about:blank");
});

test("a person drives a sub-agent's tab while another's page moves: view and keys stay on it", async (t) => {
  const { run, person } = await joinedOnA(t);
  assert.equal(await person.type(), `${A}next`);
  run.fake.move(run.fake.tabAt(B).targetId, `${B}self`);
  await run.stays(`${A}next`);
  assert.equal(await person.type(), `${A}next`, "the keys stay with the view");
  person.ws.destroy();
  await run.screen(`${B}self`);
});

test("a pop-up opened without an opener during a sub-agent's run is that sub-agent's: the view does not jump to it", async (t) => {
  const run = await watching(t, ["lead", "A"]);
  const held = run.fake.stall((method, params) => method === "Page.navigate" && params.url === `${A}next`);
  const under = run.goto("A", `${A}next`);
  await held.reached;
  run.fake.open("https://ad.test/");
  await run.stays(HOME);
  held.release();
  await under;
  assert.equal(await run.at("A"), `${A}next`, "A stays on its page");
  assert.equal((await tabsOfA(run)).tabs.length, 2, "both its tabs are on the record");
  await run.stays(HOME);
  await run.browser.endCaller(run.root, "A", ctx);
  assert.deepEqual(run.fake.addresses(), [HOME], "its end closes both");
});

test("under a person's hands the view follows the pop-up their tab opens, and goes back when it closes", async (t) => {
  const { run, person } = await joinedOnA(t);
  await person.type();
  run.fake.open("https://signin.test/", run.fake.tabAt(`${A}next`).targetId);
  await run.screen("https://signin.test/");
  run.fake.move(run.fake.tabAt(B).targetId, `${B}self`);
  await pastChange();
  assert.equal(await person.type(), "https://signin.test/");
  run.fake.close(run.fake.tabAt("https://signin.test/").targetId);
  await run.screen(`${A}next`);
});

test("a viewer that comes back while the person still drives finds the tab it left", async (t) => {
  const run = await viewed(t, { gates: createDrivingGates({ idleMs: 30_000 }) });
  // B's tab first: a new stream that only went by the browser's list would take it.
  await run.goto("B", B);
  await run.goto("A", `${A}next`);
  const first = await run.join();
  // Opened after the tabs moved, a view has the browser's list to go by; from here it hears each move.
  await run.screen(B);
  run.fake.move(run.fake.tabAt(`${A}next`).targetId, `${A}here`);
  await run.screen(`${A}here`);
  await pastChange();
  await first.type();
  first.ws.destroy();
  await run.screen(undefined);
  run.fake.move(run.fake.tabAt(B).targetId, `${B}self`);
  const again = await run.join();
  await run.screen(`${A}here`);
  await pastChange();
  assert.equal(await again.type(), `${A}here`);
});

test("a person who pauses ten seconds, then types, is still on the tab they were on", async (t) => {
  // The driving window a run has, 3 s: after it the agents go on, and the view still waits for the person.
  const { run, person } = await joinedOnA(t, { gates: createDrivingGates() });
  assert.equal(await person.type(), `${A}next`);
  run.fake.move(run.fake.tabAt(B).targetId, `${B}self`);
  await pause(10_000);
  assert.equal(await person.type(), `${A}next`);
  assert.equal(await person.type(), `${A}next`);
  assert.equal(run.fake.screen(), `${A}next`);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  t.mock.timers.tick(61_000);
  run.fake.move(run.fake.tabAt(`${B}self`).targetId, `${B}later`);
  await run.screen(`${B}later`);
});

test("a click or a key that comes right after the view changed tab reaches neither page", async (t) => {
  const run = await watching(t, ["A"]);
  const person = await run.join();
  await run.goto("B", B);
  await run.screen(B);
  for (const message of [
    { type: "mouse", action: "down", x: 100, y: 200, button: "left" }, { type: "mouse", action: "up", x: 100, y: 200, button: "left" },
    { type: "key", action: "down", key: "a", code: "KeyA", text: "a" }, { type: "key", action: "up", key: "a", code: "KeyA" },
    { type: "text", text: "secret" },
  ]) person.ws.sendJson(message);
  await pause(300);
  assert.deepEqual(run.fake.calls.filter((c) => c.method.startsWith("Input.")), [], "none reached a page");
  await pastChange();
  assert.equal(await person.type(), B, "a second later it goes to the tab shown");
});

test("a hand-over the lead asks for shows the lead's tab, though it is blank", async (t) => {
  const port = handoffs();
  const run = await watching(t, ["A"], { extension: { handoff: port.handoff } });
  const first = run.fake.state.tabs.at(-1).targetId;
  const waiting = run.call("lead", "browser_request_handoff", askFor());
  assert.ok(await until(() => port.asked.length === 1));
  await run.screen("about:blank");
  assert.equal(run.fake.state.tabs.find((tab) => tab.url === "about:blank")?.targetId, first, "the lead's own");
  port.finish();
  assert.equal((await waiting).isError, false);
  await run.screen(A);
});

for (const [name, asker, url, types] of [
  ["while a hand-over holds the session, the view and the keys are on the tab of the sub-agent that asked", "B", B, true],
  ["while a hand-over holds the session, the view and the keys are on the lead's tab when the lead asks, blank or not", "lead", "about:blank", true],
  ["after a hand-over the view is back on the tab of the person's last input", "B", B, false],
]) {
  test(name, async (t) => {
    const port = handoffs();
    const run = await viewed(t, { extension: { handoff: port.handoff } });
    await run.goto("B", B);
    await run.goto("A", A);
    await run.watch();
    const first = run.call("A", "browser_request_handoff", askFor());
    assert.ok(await until(() => port.asked.length === 1));
    await run.screen(A);
    const person = await run.join();
    await pastChange();
    assert.equal(await person.type(), A);
    port.finish();
    assert.equal((await first).isError, false);
    // The person's driving window is over, their viewer still there.
    await pause(1_100);
    const second = run.call(asker, "browser_request_handoff", askFor());
    await run.screen(url);
    if (types) {
      person.ws.sendJson({ type: "text", text: "x" });
      await pause(300);
      assert.equal(typed(run).length, 1, "a key right after the change reaches neither page");
      await pastChange();
      assert.equal(await person.type(), url);
    }
    port.finish();
    assert.equal((await second).isError, false);
    if (!types) return run.screen(A);
    run.fake.move(run.fake.tabAt(A).targetId, `${A}later`);
    await run.stays(url);
  });
}

test("the last sub-agent lets go and the lead never browsed: the session is released, once", async (t) => {
  const run = await opened(t, ["A"]);
  const out = JSON.parse(await run.ok("A", "browser_release"));
  assert.equal(out.released, true, JSON.stringify(out));
  assert.ok(await until(() => run.backend.tally().releases === 1), "released at the provider");
  await run.browser.endCaller(run.root, "A", ctx);
  await releaseTime();
  assert.equal(run.backend.tally().releases, 1);
  assert.equal(run.backend.tally().creates, 1);
});

test("the last sub-agent finishes and is written to again within the idle time: the same session, still signed in", async (t) => {
  const run = await opened(t, ["A"], { policy: { ...POLICY, idleReleaseS: 30 } });
  const session = async () => (await run.state()).sessions.map(({ resourceId, state }) => ({ resourceId, state }));
  const before = await session();
  await run.browser.endCaller(run.root, "A", ctx);
  assert.equal(run.fake.tabAt(A), undefined, "its tab closed");
  await releaseTime();
  assert.match(await run.ok("A", "browser_read", { what: "url" }), /tab was closed/);
  await run.goto("A", A);
  assert.deepEqual(await session(), before);
  assert.deepEqual([run.backend.tally().creates, run.backend.tally().releases], [1, 0]);
});

async function idled(run, since) {
  assert.ok(await until(() => run.backend.tally().releases === 1, 10_000), "released at the provider");
  const record = await until(async () => (await run.state()).sessions.find((one) => one.state === "released"), 2_000);
  assert.equal(record.releaseReason, "idle");
  return { record, after: Date.parse(record.endedAt) - since };
}

test("the last sub-agent finishes and nobody comes back: released once by the idle clock, charged to that moment, nothing left open", async (t) => {
  const run = await opened(t, ["A"], { policy: { ...POLICY, idleReleaseS: 2 } });
  const last = Date.now();
  await pause(1_200);
  await run.browser.endCaller(run.root, "A", ctx);
  assert.equal(run.backend.tally().releases, 0, "the end releases nothing");
  const { record, after } = await idled(run, last);
  assert.ok(after > 1_800 && after < 2_900, `the clock ran from the last call, not from the end at 1200 ms: ${after} ms`);
  assert.equal(record.spent.final, true);
  assert.equal(record.spent.chargedThrough, record.endedAt, "charged to the release");
  await pause(2_500);
  assert.deepEqual((await run.state()).sessions.map((one) => [one.state, one.spent]), [["released", record.spent]], "and no further");
  assert.deepEqual([run.backend.tally().creates, run.backend.tally().releases, run.backend.live().length], [1, 1, 0]);
});

test("an end that waited for a person's hands does not start the idle clock anew", async (t) => {
  const gates = createDrivingGates({ idleMs: 400 });
  const run = await opened(t, ["A"], { policy: { ...POLICY, idleReleaseS: 3 }, extension: { gates } });
  const last = Date.now();
  const { tag } = (await run.state()).sessions[0];
  gates(tag).input();
  await run.browser.endCaller(run.root, "A", ctx);
  for (; Date.now() - last < 1_500; await pause(100)) gates(tag).input();
  assert.ok(run.fake.tabAt(A), "the tab waits for their hands");
  assert.ok(await until(() => !run.fake.tabAt(A)), "and closes once they are off");
  const { after } = await idled(run, last);
  assert.ok(after > 2_800 && after < 3_900, `the clock ran from the last call, not from the end after 1900 ms: ${after} ms`);
});

for (const [name, who, arrange, then] of [
  ["one of two sub-agents lets go: the session stays", ["A", "B"], () => {}, async (run, answer) => {
    assert.equal(JSON.parse(answer).released, false, answer);
    assert.equal(await run.at("B"), B);
  }],
  ["the lead's tab has a page it never opened (a person's sign-in): the session stays", ["A"], (run) => run.fake.move(run.fake.state.tabs.find((tab) => tab.url === "about:blank").targetId, HOME), async (run) => assert.equal(await run.at("lead"), HOME)],
  ["a run that waits for its person keeps the session when the last sub-agent lets go", ["A"], async (run, t) => t.after(run.browser.keepForPerson((await run.state()).sessions[0].tag)), (run) => assert.equal(run.fake.tabAt(A), undefined)],
]) {
  test(name, async (t) => {
    const run = await opened(t, who);
    await arrange(run, t);
    const answer = await run.ok("A", "browser_release");
    await releaseTime();
    assert.equal(run.backend.tally().releases, 0);
    await then(run, answer);
  });
}

test("the lead's call under way as the last sub-agent lets go keeps the session, though its tab is still blank", async (t) => {
  const run = await opened(t, ["A"], { parallel: true });
  const held = run.fake.stall((method, params) => method === "Page.navigate" && params.url === HOME);
  const both = run.together(["lead", "run", gotoStep(HOME)], ["A", "browser_release"]);
  await held.reached;
  assert.ok(await until(() => !run.fake.tabAt(A)), "A's tab closed meanwhile");
  await pause(200);
  held.release();
  const [, released] = await both;
  assert.equal(JSON.parse(released.text).released, false, released.text);
  assert.equal(await run.at("lead"), HOME);
  await releaseTime();
  assert.equal(run.backend.tally().releases, 0);
  assert.equal(run.backend.tally().creates, 1);
});

for (const [name, closing] of [
  ["another caller's first call, come while the release closes the last tab, gets a new session and never the released one", true],
  ["a release and another caller's first call in one answer: the call keeps the session or opens a new one", false],
]) {
  test(name, async (t) => {
    const run = await opened(t, ["A"], { parallel: true });
    const held = closing ? run.fake.stall((method) => method === "Target.closeTarget") : undefined;
    const both = run.together(["A", "browser_release"], ["B", "run", gotoStep(B)]);
    if (held) {
      await held.reached;
      await pause(100);
      held.release();
    }
    for (const answer of await both) assert.equal(answer.isError, false, answer.text);
    assert.equal(await run.at("B"), B);
    if (closing) assert.ok(await until(() => run.backend.tally().releases === 1));
    const { creates, releases } = run.backend.tally();
    if (closing) assert.equal(creates, 2);
    else assert.equal(creates - releases, 1, `one open session: ${creates} made, ${releases} released`);
  });
}

test("a sub-agent that finishes under a person's hands: its tab waits until they are off, and the session stays", async (t) => {
  const run = await watching(t, ["A"]);
  const person = await run.join();
  await person.type();
  await run.browser.endCaller(run.root, "A", ctx);
  await run.stays(A);
  assert.ok(await until(() => !run.fake.tabAt(A)), "closed once their hands are off");
  await releaseTime();
  assert.equal(run.backend.tally().releases, 0);
});

for (const [name, again] of [
  ["a sub-agent finishes under a person's hands and is written to again: nothing of its closes when they let go", ({ called }) => called.abort()],
  ["one that began again with a call, refused while the person drives, keeps its tab too", async ({ run }) => {
    const refused = await run.call("A", "snapshot");
    assert.match(refused.text, /person_driving/);
  }],
]) {
  test(name, async (t) => {
    const gates = createDrivingGates({ idleMs: 600 });
    const run = await opened(t, ["A"], { extension: { gates } });
    const session = (await run.state()).sessions[0];
    const called = new AbortController();
    gates(session.tag).input();
    await run.browser.endCaller(run.root, "A", withAbortSignal(called.signal, ctx));
    await again({ run, called });
    await pause(900);
    assert.ok(run.fake.tabAt(A), "its tab and its page stay");
    const reread = await run.ok("A", "browser_read", { what: "url" });
    assert.match(reread, /a\.test/);
    assert.doesNotMatch(reread, /tab was closed/);
    assert.deepEqual([(await run.state()).sessions[0].resourceId, run.backend.tally().releases], [session.resourceId, 0], "and the session");
    await run.browser.endCaller(run.root, "A", ctx);
    assert.equal(run.fake.tabAt(A), undefined, "its next end closes it");
  });
}

async function restartable(t) {
  const dir = await scratch(t, "tabs-");
  const fake = await fakeTabs();
  let last;
  t.after(async () => { await last.close(); await fake.close_server(); });
  const open = async (options = {}) => (last = await rig(t, { fake, storage: await openNodeSqliteStorage(path.join(dir, "run.sqlite")), ...options }));
  const first = await open();
  return { fake, first, again: async () => { await first.close(); return open({ backend: first.backend }); } };
}
const tabsOfA = async (run) => (await run.state()).sessions[0].callers.A;

for (const [name, fails] of [["a pop-up a call moved to is where the sub-agent goes on after a restart", false], ["a call that moved to a pop-up and then failed leaves the pop-up on the record", true]]) {
  test(name, async (t) => {
    const { fake, first, again } = await restartable(t);
    await first.goto("A", A);
    const popup = fake.open("https://popup.test/", fake.tabAt(A).targetId).targetId;
    if (fails) {
      fake.fail((method) => method === "Accessibility.getFullAXTree");
      assert.equal((await first.call("A", "snapshot")).isError, true);
    } else assert.match(await first.ok("A", "snapshot"), /opened a new tab/);
    assert.equal((await tabsOfA(first)).tab, popup, "on the record as the call ends");
    const second = await again();
    assert.equal(await second.at("A"), "https://popup.test/");
  });
}

test("a tab opened for a sub-agent's closed one is its own after a restart, and is closed when it ends", async (t) => {
  const { fake, first, again } = await restartable(t);
  await first.goto("lead", HOME);
  await first.goto("A", A);
  fake.close(fake.tabAt(A).targetId);
  assert.match(await first.ok("A", "snapshot"), /about:blank/);
  const replacement = fake.tabAt("about:blank").targetId;
  const saved = await tabsOfA(first);
  assert.equal(saved.tab, replacement);
  assert.ok(saved.tabs.includes(replacement), "it is A's own");
  const second = await again();
  await second.goto("A", `${A}next`);
  assert.equal(fake.tabAt(`${A}next`)?.targetId, replacement, "it goes on in the replacement");
  await second.browser.endCaller(second.root, "A", ctx);
  assert.deepEqual(fake.state.tabs.map((tab) => tab.url), [HOME]);
});

for (const [name, who, rest] of [
  ["a sub-agent that has opened no page cannot hand over: nothing is held", ["A"], async (run) => {
    await run.refused("B");
    await run.reads("A");
    await run.goto("B", B);
    assert.equal((await run.hand("B")).isError, false, "once it has a page, it can");
    assert.equal(run.asked.length, 1);
  }],
  ["a sub-agent that let its tab go cannot hand over: nothing is held", ["A", "B"], async (run) => {
    await run.ok("B", "browser_release");
    await run.refused("B");
    await run.reads("A");
  }],
  ["a caller whose tab was closed under it cannot hand over, the lead no more than a sub-agent", ["lead", "A"], async (run) => {
    run.fake.close(run.fake.tabAt(A).targetId);
    await run.refused("A");
    await run.ok("A", "snapshot");
    await run.goto("A", A);
    run.fake.close(run.fake.tabAt(HOME).targetId);
    await run.refused("lead");
  }],
]) {
  test(name, async (t) => {
    const port = handoffs(Infinity);
    const run = await opened(t, who, { extension: { handoff: port.handoff } });
    const hand = (who) => run.call(who, "browser_request_handoff", askFor());
    const refused = async (who) => {
      const answer = await hand(who);
      assert.equal(answer.isError, true, answer.text);
      assert.match(answer.text, /You have no page open for a person to look at: open the page first/);
      assert.equal(port.asked.length, 0, "no person was asked");
      assert.equal((await run.state()).sessions[0].state, "live");
    };
    await rest({ ...run, asked: port.asked, hand, refused });
  });
}
