// The browser of a Codex or Claude Code run, whose sub-agents' calls run on the root conversation and are told apart by the
// sub-agent each is booked under. Bound as the CLI spec binds it, on the faux browser vendor and a fake Chrome with tabs.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { inspect } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import * as faux from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { chrome } from "./fixtures/faux-browser-tabs.mjs";
import { scratch, toolLedger, wholeLines } from "./support.mjs";

const { FAUX_BROWSER_ENV } = await import("../dist/tools.js");
const { FAUX_ENV } = await import("../dist/model.js");
const { TOOL_PLANE_ENV } = await import("../dist/tool-plane.js");
const { hostLifecycle } = await import("../dist/runner/adapter-loop.js");
const { browserHostTools, hostToolCtxOf } = await import("../dist/runner/adapter-run-spec.js");
const { bookedIn } = await import("../dist/paid-calls.js");
const { priceEnvOf } = await import("../dist/browser-cost.js");
const { heldRedactor, runnerSecrets, secretRedactor } = await import("../dist/runner/redact.js");

const HOME = "https://home.test/";
const A = "https://a.test/";
const B = "https://b.test/";

after(() => chrome.close_server());

/** `tabs`: AGENTRUN_BROWSER_CHILD_TABS as the runner has it (null: unset). */
async function rig(t, tabs = "1") {
  const dir = await scratch(t);
  const work = join(dir, "run", "work");
  mkdirSync(work, { recursive: true });
  const env = { [FAUX_ENV]: "faux", [FAUX_BROWSER_ENV]: new URL("./fixtures/faux-browser-tabs.mjs", import.meta.url).pathname, [TOOL_PLANE_ENV]: JSON.stringify({ browser: "browserbase" }), [priceEnvOf("browserbase")]: "0.6", BROWSERBASE_API_KEY: "fake-test-key", BROWSERBASE_PROJECT_ID: "fake-project", ...(tabs === null ? {} : { AGENTRUN_BROWSER_CHILD_TABS: tabs }) };
  const lifecycle = hostLifecycle();
  const registry = createRegistry();
  const paid = await toolLedger(5);
  const host = { where: { root: join(dir, "run"), work, ref: { id: "run-1" } }, env, redact: heldRedactor(secretRedactor(runnerSecrets(env, []))), install: (extension) => registry.install(extension), ...lifecycle.register, ledger: { paid } };
  let harness;
  const { tools } = await browserHostTools(host, ["browser"], { browser: "browserbase" }, hostToolCtxOf({ get harness() { return harness; } }, ctx, new Map(), work));
  const models = createModels();
  models.setProvider(faux.fauxProvider({ models: [{ id: "faux-1" }] }).provider);
  const storage = new MemoryStorage();
  harness = await Harness.open(storage, { models, registry, onReport: () => {} }, ctx);
  t.after(async () => {
    for (const stop of lifecycle.beforeRelease) await stop(harness)?.catch(() => undefined);
    await harness.close(ctx).catch(() => undefined);
  });
  await harness.root(ctx, { agent: { model: { provider: "faux", modelId: "faux-1" } }, init: async (tx, id) => { for (const write of lifecycle.onConversation) await write(tx, Number(id)); } });
  for (const settle of lifecycle.beforeResume) await settle(harness);
  // Its tasks run, a session's release among them, as in a run.
  harness.resume();

  let calls = 0;
  /** A call of `tool` as the adapter loop makes it: booked under the call, and under the sub-agent whose it is. */
  const call = async (child, tool, args) => {
    const id = `call-${(calls += 1)}`;
    const answer = await bookedIn({ call: id, ...(child ? { conversation: child } : {}), paid }, () => tools.find((one) => one.name === tool).call(args, { callId: id, signal: new AbortController().signal }));
    assert.equal(answer.isError, false, `${child ?? "lead"}'s ${tool}: ${answer.text}`);
    return answer.text;
  };
  const goto = (child, url) => call(child, "run", { actions: [{ op: "goto", url }] });
  const read = async (child) => (await call(child, "browser_read", { what: "url" })).match(/https:\/\/[a-z]+\.test\/|about:blank/g)?.at(-1);

  const end = async (child) => { for (const ended of lifecycle.childEnded) await ended(harness, child); };
  /** Whether anything the run stored names a caller of its browser. */
  const callersKept = () => /\bcallers\b/.test(inspect(storage, { depth: Infinity, maxStringLength: Infinity, maxArrayLength: Infinity }));
  return { harness, lifecycle, call, goto, read, end, callersKept };
}

// First: the one fake Chrome's first tab, the lead's, must not have been used.
test("a sub-agent that only finishes leaves the run's session, and the last one's browser_release ends it at once", { timeout: 60_000 }, async (t) => {
  const log = join(await scratch(t), "browser.log");
  process.env.FAUX_BROWSER_LOG = log;
  t.after(() => { delete process.env.FAUX_BROWSER_LOG; });
  const { call, goto, read, end } = await rig(t);
  const made = (op) => wholeLines(readFileSync(log, "utf8")).filter((line) => JSON.parse(line).op === op).length;

  await goto("child-a", A);
  await goto("child-b", B);
  await end("child-a");
  assert.equal(await read("child-b"), B);
  await end("child-b");
  await sleep(300);
  assert.equal(made("release"), 0, "the last to finish releases nothing");
  await goto("child-b", B);
  assert.equal(made("create"), 1, "written to again, it is in the same session");
  await call("child-b", "browser_release", {});
  for (const until = Date.now() + 5_000; made("release") === 0 && Date.now() < until;) await sleep(20);
  assert.equal(made("release"), 1);
});

test("a CLI run's sub-agents each browse in a tab of their own, in the run's one session, and one that ends closes its tab", { timeout: 60_000 }, async (t) => {
  const { goto, read, end, callersKept } = await rig(t);
  await goto(undefined, HOME);
  await goto("child-a", A);
  await goto("child-b", B);
  assert.equal(await read("child-a"), A);
  assert.equal(await read("child-b"), B);
  assert.equal(await read(undefined), HOME);
  assert.ok(callersKept());

  await end("child-a");
  assert.deepEqual(chrome.addresses(), [B, HOME].sort());
  assert.equal(await read("child-b"), B);
  assert.equal(await read(undefined), HOME);
});

test("a sub-agent written to again before its end was carried out keeps its tab", { timeout: 60_000 }, async (t) => {
  const { harness, lifecycle, goto, read } = await rig(t);
  await goto("child-c", "https://c.test/");
  const ending = lifecycle.childEnded.map((ended) => ended(harness, "child-c"));
  for (const began of lifecycle.childBegan ?? []) began(harness, "child-c");
  await Promise.all(ending);
  assert.ok(chrome.addresses().includes("https://c.test/"), "its page is there");
  assert.equal(await read("child-c"), "https://c.test/");
});

test("with the setting unset a CLI run's sub-agents share the run's one tab, and none is closed as one ends", { timeout: 60_000 }, async (t) => {
  const { lifecycle, goto, read, end, callersKept } = await rig(t, null);
  const before = chrome.addresses().length;
  await goto(undefined, HOME);
  await goto("child-a", A);
  const open = chrome.addresses();
  assert.ok(open.length <= before + 1, `one tab for the run: ${open}`);
  await goto("child-b", B);
  assert.equal(chrome.addresses().length, open.length, "another sub-agent opens no tab");
  for (const who of ["child-a", "child-b", undefined]) assert.equal(await read(who), B, `${who ?? "the lead"} reads the page the last one opened`);
  assert.deepEqual([lifecycle.childBegan, lifecycle.childEnded], [[], []], "the browser hears of no sub-agent");
  await end("child-a");
  assert.equal(chrome.addresses().length, open.length);
  assert.equal(await read("child-b"), B);
  assert.equal(callersKept(), false, "the session's record names no caller");
});
