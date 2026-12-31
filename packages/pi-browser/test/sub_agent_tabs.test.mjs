// Each sub-agent of a run has a tab of its own in the run's one browser session (BrowserExtensionOptions.caller): what one
// caller opens, reads, clicks, releases or loses is never another's. Through the durable harness and the raw-CDP driver,
// against a fake Chrome with several tabs.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { cdpDriver } from "@parcha/pi-browser/driver/cdp";
import { createBrowserExtension } from "@parcha/pi-browser/durable";
import { createLiveView, liveViewProvider } from "@parcha/pi-browser/live-view";
import { FakeBackend } from "@parcha/pi-browser/testing";
import { createDrivingGates } from "../dist/core/driving.js";
import { fakeTabs } from "./fixtures/fake-tabs.mjs";

const HOME = "https://home.test/";
const A = "https://a.test/";
const B = "https://b.test/";
const POLICY = { proxies: false, verified: false, captcha: false, geolocation: null, region: null, contextId: null, sessionTimeoutS: 1800, idleReleaseS: 0, batchTimeoutMs: 60_000 };
const textOf = (message) => (message?.content ?? []).filter((part) => part.type === "text").map((part) => part.text).join("");

/** One run over `fake`'s browser. A call's id begins with who made it: "lead", or a sub-agent's name. */
async function rig(t, { policy = POLICY, extension = {}, storage, fake: given, backend = new FakeBackend(), wrap = (provider) => provider } = {}) {
  const fake = given ?? await fakeTabs();
  const provider = wrap(Object.assign(Object.create(backend.provider), { attach: async () => ({ sdkCdpUrl: fake.url }) }));
  const browser = createBrowserExtension({
    provider: () => provider, driver: cdpDriver(),
    evidence: { file: async (label, record) => ({ path: `evidence/${label}/${record.tool}.md`, bodyLine: 1 }) },
    caller: (api) => (api.callId.startsWith("lead:") ? undefined : api.callId.split(":")[0]),
    ...extension,
  });
  let pending = null;
  let answered = null;
  let n = 0;
  const model = fauxProvider({ models: [{ id: "faux-1" }] });
  model.setResponses(Array.from({ length: 200 }, () => (context) => {
    if (pending) {
      const next = pending;
      pending = null;
      return fauxAssistantMessage([fauxToolCall(next.tool, next.args, { id: next.id })], { stopReason: "toolUse" });
    }
    answered = context.messages.filter((message) => message.role === "toolResult").at(-1);
    return fauxAssistantMessage([fauxText("done")], { stopReason: "stop" });
  }));
  const models = createModels();
  models.setProvider(model.provider);
  const registry = createRegistry();
  registry.install(browser.extension);
  const harness = await Harness.open(storage ?? new MemoryStorage(), { models, registry }, ctx);
  const root = await harness.root(ctx, { agent: { model: { provider: "faux", modelId: "faux-1" } }, init: async (tx, id) => { Object.assign(await tx.doc(browser.docs.Config, id), { label: "node-a", run: "run-tabs", policy }); } });
  await browser.reconcile(harness, () => true, ctx);
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await browser.close();
    await harness.close(ctx);
  };
  t.after(async () => { await close(); if (!given) await fake.close_server(); });

  /** One tool call by `who`, to its answer. */
  const call = async (who, tool, args = {}) => {
    const id = `${who}:${tool}-${++n}-${Math.random().toString(36).slice(2, 8)}`;
    pending = { tool, args, id };
    answered = null;
    await (await root.submit({ type: "input", content: "go" }, ctx)).wait(ctx);
    assert.equal(answered?.toolCallId, id, `${who}'s ${tool} was answered`);
    return { text: textOf(answered), isError: answered.isError === true };
  };
  const ok = async (who, tool, args) => {
    const out = await call(who, tool, args);
    assert.equal(out.isError, false, `${who}'s ${tool}: ${out.text}`);
    return out.text;
  };
  const goto = (who, url) => ok(who, "run", { actions: [{ op: "goto", url }] });
  /** The address `who`'s next read is of: the answer's last, after any notice of an earlier page. */
  const at = async (who) => {
    const read = await ok(who, "browser_read", { what: "url" });
    return read.match(/https:\/\/[a-z.]+\.test\/[a-z]*|about:blank/g)?.at(-1) ?? read;
  };
  /** The snapshot id of the Send button on `who`'s page. */
  const sendId = async (who) => {
    const shot = await ok(who, "snapshot");
    const id = /\[([0-9]+-[0-9]+)\] button "Send"/.exec(shot)?.[1];
    assert.ok(id, `${who}'s snapshot shows the Send button: ${shot}`);
    return id;
  };
  const click = (who, id) => call(who, "run", { actions: [{ op: "click", id }] });
  const state = async () => (await harness.snapshot(browser.docs.Sessions, root.id, ctx));
  return { fake, backend, browser, harness, root, call, ok, goto, at, sendId, click, state, close };
}

test("two sub-agents: what one opens is not what the other reads", async (t) => {
  const run = await rig(t);
  await run.goto("A", A);
  await run.goto("B", B);
  assert.equal(await run.at("A"), A);
  assert.equal(await run.at("B"), B);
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
  const run = await rig(t);
  await run.goto("lead", HOME);
  await run.goto("A", A);
  const [made] = run.fake.calls.filter((c) => c.method === "Target.createTarget");
  assert.deepEqual(made.params, { url: "about:blank", newWindow: true, width: 1000, height: 700 });
});

test("a sub-agent's release closes its own tab alone: the other pages and the session stand", async (t) => {
  const run = await rig(t);
  await run.goto("lead", HOME);
  await run.goto("A", A);
  await run.goto("B", B);
  const released = await run.ok("A", "browser_release");
  assert.match(released, /tab/);
  assert.deepEqual(run.fake.addresses(), [B, HOME].sort());
  assert.equal(await run.at("B"), B);
  assert.equal(await run.at("lead"), HOME);
  assert.equal(await run.at("A"), "about:blank", "A starts again on a blank tab of its own");
  assert.equal(run.backend.tally().releases, 0);
  assert.equal(run.backend.tally().creates, 1);
});

test("a sub-agent's relaunch gives it a new tab: the other pages and the session stand", async (t) => {
  const run = await rig(t);
  await run.goto("lead", HOME);
  await run.goto("A", A);
  await run.goto("B", B);
  const old = run.fake.tabAt(A).targetId;
  await run.ok("A", "browser_relaunch");
  assert.equal(run.fake.state.tabs.some((tab) => tab.targetId === old), false, "A's old tab is closed");
  assert.equal(await run.at("A"), "about:blank");
  assert.equal(await run.at("B"), B);
  assert.equal(await run.at("lead"), HOME);
  assert.equal(run.backend.tally().releases, 0);
  assert.equal(run.backend.tally().creates, 1);
});

test("a sub-agent's relaunch that asks for what only a new session has is refused, and changes nothing", async (t) => {
  const run = await rig(t);
  await run.goto("A", A);
  const out = await run.call("A", "browser_relaunch", { verified: true });
  assert.equal(out.isError, true, out.text);
  assert.match(out.text, /"code":"refused"/);
  assert.equal(await run.at("A"), A);
  assert.equal(run.backend.tally().creates, 1);
});

test("the lead's release still ends the session for every caller, and a sub-agent is told", async (t) => {
  const run = await rig(t);
  await run.goto("lead", HOME);
  await run.goto("A", A);
  await run.ok("lead", "browser_release");
  // The browser of the next session is a new one.
  run.fake.close(run.fake.tabAt(A).targetId);
  const read = await run.ok("A", "snapshot");
  assert.match(read, new RegExp(`${A.replace(/\./g, "\\.")}`), "told what page it had");
  assert.equal(run.backend.tally().creates, 2);
});

test("a sub-agent ends: its tab and the ones its pages opened close, the lead's and the others' stand", async (t) => {
  const run = await rig(t);
  await run.goto("lead", HOME);
  await run.goto("A", A);
  await run.goto("B", B);
  run.fake.open("https://popup.test/", run.fake.tabAt(A).targetId);
  await run.ok("A", "snapshot");
  await run.browser.endCaller(run.root, "A", ctx);
  assert.deepEqual(run.fake.addresses(), [B, HOME].sort());
  assert.equal(await run.at("lead"), HOME);
  assert.equal(await run.at("B"), B);
  assert.equal(run.backend.tally().releases, 0);
  // One that is heard from again starts on a new blank tab, and is told once.
  const again = await run.ok("A", "browser_read", { what: "url" });
  assert.match(again, /tab was closed/);
  assert.match(again, /about:blank/);
  assert.doesNotMatch(await run.ok("A", "browser_read", { what: "url" }), /tab was closed/);
});

test("a sub-agent follows the tab its own page opened; the lead and the others do not", async (t) => {
  const run = await rig(t);
  await run.goto("lead", HOME);
  await run.goto("A", A);
  run.fake.open("https://popup.test/", run.fake.tabAt(A).targetId);
  assert.match(await run.ok("lead", "snapshot"), /home\.test/);
  assert.equal(await run.at("lead"), HOME);
  assert.match(await run.ok("A", "snapshot"), /opened a new tab/);
  assert.equal(await run.at("A"), "https://popup.test/");
});

test("a sub-agent's tab is gone: it takes no other caller's tab", async (t) => {
  const run = await rig(t);
  await run.goto("lead", HOME);
  await run.goto("B", B);
  await run.goto("A", A);
  run.fake.close(run.fake.tabAt(A).targetId);
  assert.match(await run.ok("A", "snapshot"), /about:blank/);
  assert.equal(await run.at("A"), "about:blank");
  assert.equal(await run.at("B"), B);
  assert.equal(await run.at("lead"), HOME);
});

test("the lead's tab is gone: it takes no sub-agent's tab", async (t) => {
  const run = await rig(t);
  await run.goto("lead", HOME);
  await run.goto("A", A);
  run.fake.close(run.fake.tabAt(HOME).targetId);
  assert.match(await run.ok("lead", "snapshot"), /about:blank/);
  assert.equal(await run.at("A"), A);
});

test("a send held back in the lead's tab is held back in a sub-agent's tab too, by one watch for the session", async (t) => {
  const asked = [];
  const run = await rig(t, { extension: { sends: { holds: true, admit: async (send) => { asked.push(send.host); return "No more sends in this run."; } } } });
  await run.goto("lead", HOME);
  const lead = await run.click("lead", await run.sendId("lead"));
  assert.match(lead.text, /No more sends/);
  await run.goto("A", A);
  const sub = await run.click("A", await run.sendId("A"));
  assert.match(sub.text, /No more sends/);
  assert.notEqual(run.fake.tabAt(A).targetId, run.fake.tabAt(HOME).targetId, "A has a tab of its own");
  assert.deepEqual(run.fake.state.failed.map((post) => post.page), [HOME, A]);
  assert.deepEqual(run.fake.state.sent, []);
  assert.deepEqual(asked, ["home.test", "a.test"]);
});

test("a run that lets no request out holds a sub-agent's tab as it holds the lead's", async (t) => {
  const run = await rig(t, { policy: { ...POLICY, actions: "deny" } });
  await run.goto("lead", HOME);
  await run.click("lead", await run.sendId("lead"));
  await run.goto("A", A);
  const out = await run.click("A", await run.sendId("A"));
  assert.equal(out.isError, false, out.text);
  assert.notEqual(run.fake.tabAt(A).targetId, run.fake.tabAt(HOME).targetId);
  assert.deepEqual(run.fake.state.failed.map((post) => post.page), [HOME, A]);
  assert.deepEqual(run.fake.state.sent, []);
});

test("after the host is restarted on the same session, each caller is back on its own tab", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tabs-"));
  const fake = await fakeTabs();
  t.after(async () => { await fake.close_server(); fs.rmSync(dir, { recursive: true, force: true }); });
  const first = await rig(t, { fake, storage: await openNodeSqliteStorage(path.join(dir, "run.sqlite")) });
  await first.goto("lead", HOME);
  await first.goto("A", A);
  await first.goto("B", B);
  await first.close();
  // The session is the same one at the provider, for the second process's custody.
  const second = await rig(t, { fake, storage: await openNodeSqliteStorage(path.join(dir, "run.sqlite")), backend: first.backend });
  assert.equal(await second.at("B"), B);
  assert.equal(await second.at("A"), A);
  assert.equal(await second.at("lead"), HOME);
  await second.close();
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

const until = async (check, ms = 5000) => { for (let i = 0; i < ms / 10 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 10)); return check(); };

test("the live view shows the lead's tab, the asking sub-agent's while its hand-over holds the session, then the lead's again", async (t) => {
  const gates = createDrivingGates();
  const view = createLiveView({ hostOrigin: "'self'", viewer: { html: "<!doctype html>", js: "", css: "" }, gates });
  t.after(() => view.close());
  let answer = "pending";
  const asked = [];
  const handoff = { request: async (ask) => { asked.push(ask); return { interactionId: "i-1" }; }, outcome: async () => answer };
  const run = await rig(t, { wrap: (provider) => liveViewProvider(provider, view), extension: { gates, handoff } });
  await run.goto("lead", HOME);
  await run.goto("A", A);
  const [record] = (await run.state()).sessions;
  await view.open(record.tag, run.fake.url);
  const unwatch = view.watch(record.tag, { frame() {}, ended() {} });
  t.after(() => unwatch?.());
  assert.ok(await until(() => run.fake.screen() === HOME), `the lead's tab, though A's moved last: ${run.fake.screen()}`);
  await run.goto("B", B);
  assert.equal(run.fake.screen(), HOME);
  const waiting = run.call("A", "browser_request_handoff", { request_id: "11111111-1111-4111-8111-111111111111", instruction: "Sign in.", completion_condition: "the account page shows" });
  assert.ok(await until(() => asked.length === 1 && run.fake.screen() === A), `the asker's tab: ${run.fake.screen()}`);
  answer = "done";
  assert.equal((await waiting).isError, false);
  assert.ok(await until(() => run.fake.screen() === HOME), `the lead's again: ${run.fake.screen()}`);
});

test("after a person drove the browser, no caller's old snapshot id still acts, whoever is told first", async (t) => {
  const gates = createDrivingGates({ idleMs: 20 });
  const run = await rig(t, { extension: { gates } });
  await run.goto("lead", HOME);
  await run.goto("A", A);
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

test("a session the provider keeps after a release is left with no sub-agent's tab", async (t) => {
  const run = await rig(t, { backend: new FakeBackend({ caps: { fixedSession: true } }) });
  await run.goto("lead", HOME);
  await run.goto("A", A);
  await run.goto("B", B);
  await run.browser.release(run.root, "close", ctx);
  assert.deepEqual(run.fake.addresses(), [HOME]);
});

test("a session the provider keeps after an idle release is left with no sub-agent's tab", async (t) => {
  const run = await rig(t, { backend: new FakeBackend({ caps: { fixedSession: true } }), policy: { ...POLICY, idleReleaseS: 0.2 } });
  await run.goto("lead", HOME);
  await run.goto("A", A);
  assert.ok(await until(() => run.fake.state.tabs.length === 1), `the lead's tab alone: ${run.fake.addresses()}`);
  assert.deepEqual(run.fake.addresses(), [HOME]);
});

test("what one sub-agent repeated holds nothing back from another", async (t) => {
  const run = await rig(t);
  await run.goto("A", A);
  await run.goto("B", B);
  let last = { isError: false, text: "" };
  for (let i = 0; i < 8 && !/already failed/.test(last.text); i += 1) last = await run.call("A", "run", { actions: [{ op: "click", id: "9-99" }] });
  assert.match(last.text, /already failed/, "A is stopped for repeating itself");
  const other = await run.call("B", "run", { actions: [{ op: "click", id: "9-99" }] });
  assert.doesNotMatch(other.text, /already failed/);
});
