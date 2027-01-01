// The browser of a Codex or Claude Code run, whose sub-agents' calls run on the root conversation and are told apart by the
// sub-agent each is booked under. Bound as the CLI spec binds it, on the faux browser vendor and a fake Chrome with tabs.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { defineDoc, defineExtension, defineTask, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { chrome } from "./fixtures/faux-browser-tabs.mjs";
import { fauxTable } from "./fixtures/faux-table.mjs";
import { storeOn } from "./store-helpers.mjs";
import { wholeLines } from "./whole-lines.mjs";
import { FAUX_BROWSER_ENV } from "../dist/tools.js";
import { FAUX_ENV } from "../dist/model.js";
import { createAdapterLoop, hostLifecycle } from "../dist/runner/adapter-loop.js";
import { cliRunSpecFromLaunch } from "../dist/runner/cli-run-spec.js";
import { startRunner } from "../dist/runner/runner.js";
import { journalEntries } from "../dist/runner/journal-reader.js";
import { putSealedKey } from "../dist/server-keys.js";
import { saveSignIn } from "../dist/sign-ins-store.js";
import { BROWSER_CHARGED, browserChargeRef } from "../dist/cap.js";
import { BROWSER_SESSION_ENDED } from "../dist/browser-sessions.js";

const HOME = "https://home.test/";
const A = "https://a.test/";
const B = "https://b.test/";

const config = defineDoc({ kind: "browser.config", version: 1, scope: "conversation", history: "latest", fork: "current", initial: () => ({}) });
const sessions = defineDoc({ kind: "browser.sessions", version: 1, scope: "conversation", history: "latest", fork: "initial", initial: () => ({ sessions: [] }) });

async function until(check, what, ms = 5_000) {
  for (const end = Date.now() + ms; ; ) {
    if (await check()) return;
    if (Date.now() > end) assert.fail(what);
    await sleep(15);
  }
}

/** A real CLI claim. The faux harness holds the lead's request open while its sub-agents call through the adapter's gate. */
async function rig(t, { tabs = "1", cli = "codex", idle, hold = false, grants = ["read", "browser"], setup } = {}) {
  let runner, unblock;
  t.after(async () => {
    unblock?.();
    await runner?.close();
    delete process.env.FAUX_BROWSER_LOG;
    delete process.env.FAUX_BROWSER_RELEASE_HOLD;
  });
  const { store, dir } = await storeOn(t);
  const done = join(dir, "done");
  const busy = join(dir, "busy");
  const release = join(dir, "release");
  const log = join(dir, "browser.log");
  process.env.FAUX_BROWSER_LOG = log;
  if (hold) {
    process.env.FAUX_BROWSER_RELEASE_HOLD = release;
    unblock = () => writeFileSync(release, "");
  }
  const ops = (op) => wholeLines(readFileSync(log, "utf8")).map((line) => JSON.parse(line)).filter((item) => item.op === op);
  const sealKey = Buffer.alloc(32, 7);
  for (const [name, value] of Object.entries({ BROWSERBASE_API_KEY: "fake-test-key", BROWSERBASE_PROJECT_ID: "fake-project" })) await putSealedKey(store, sealKey, name, value);
  const instructions = `Read, then hold a request until ${done} exists (signal ${busy}), then answer.`;
  await store.agents.create({ id: "agent", name: "Agent" }, { id: "rev", kind: "agentic", body: { instructions, harness: cli, tools: grants } });
  await saveSignIn(store, sealKey, { agentId: "agent", provider: "browserbase", pointer: "saved-context" });
  const verified = t.mock.method(store.signIns, "verify");
  const launch = { input: { content: "Browse." }, title: "Browse", place: { mode: "runner" }, harness: cli, plane: { browser: "browserbase" } };
  await store.runs.create({ id: "run-1", agentId: "agent", revisionId: "rev" }, { body: launch });
  const env = {
    [FAUX_ENV]: new URL("./fixtures/faux-model.mjs", import.meta.url).pathname,
    [FAUX_BROWSER_ENV]: new URL("./fixtures/faux-browser-tabs.mjs", import.meta.url).pathname,
    AGENTRUN_HARNESS_TABLE: fauxTable(new URL("./fixtures/faux-harness.mjs", import.meta.url)),
    NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT ?? "1",
    ...(tabs === null ? {} : { AGENTRUN_BROWSER_CHILD_TABS: tabs }),
  };
  const deps = { store, data: dir, env, sealKey, journal: (claim) => store.journal(claim), computerForClaim: async () => ({ release: async () => {} }) };
  let harness, lifecycle, tools, gate;
  const createLoop = createAdapterLoop(async (claim, run) => {
    harness = run.harness;
    const spec = await cliRunSpecFromLaunch(launch, run, deps, claim);
    lifecycle = spec.lifecycle ?? hostLifecycle();
    if (idle) lifecycle.register.onConversation(async (tx, id) => {
      (await tx.doc(config, id)).policy.idleReleaseS = idle;
    });
    setup?.(run, lifecycle);
    const open = spec.adapter.open.bind(spec.adapter);
    spec.adapter.open = (session, io) => {
      tools = session.tools;
      gate = io.gate;
      return open(session, io);
    };
    return { ...spec, lifecycle };
  });
  runner = startRunner({ store, name: "runner", live: false, createLoop, leaseMs: 60_000, stopMarginMs: 5_000 });
  await until(async () => {
    const row = await store.runs.get("run-1");
    assert.notEqual(row.state, "failed", row.summary);
    return existsSync(busy);
  }, "the lead has a request in flight", 15_000);
  const finish = async () => {
    writeFileSync(done, "");
    await until(async () => (await store.runs.get("run-1")).state === "ended", "the run ended");
  };

  let calls = 0;
  const call = async (child, tool, args) => {
    const callId = `call-${++calls}`;
    const signal = new AbortController().signal;
    assert.equal(await gate({ callId, tool, args, conversation: child }, { signal }), "allow");
    const offered = tools.find((one) => one.name === tool);
    assert.ok(offered, tools.map((one) => one.name).join(", "));
    const answer = await offered.call(args, { callId, signal });
    assert.equal(answer.isError, false, `${child ?? "lead"}'s ${tool}: ${answer.text}`);
    return answer.text;
  };
  const goto = (child, url) => call(child, "run", { actions: [{ op: "goto", url }] });
  const read = async (child) => (await call(child, "browser_read", { what: "url" })).match(/https:\/\/[a-z]+\.test\/|about:blank/g)?.at(-1);

  const end = async (child) => { for (const ended of lifecycle.childEnded) await ended(harness, child); };
  const callersKept = async () => (await harness.snapshot(sessions, ROOT_CONVERSATION_ID, ctx)).sessions.some((session) => "callers" in session);
  const entries = () => journalEntries(store.readJournal("run-1"), ctx);
  return { harness, lifecycle, call, goto, read, end, callersKept, ops, entries, finish, verified, runner, unblock, asked: () => existsSync(`${release}.asked`) };
}

test("a sub-agent that only finishes leaves the run's session, and the last one's browser_release ends it at once", { timeout: 60_000 }, async (t) => {
  const { call, goto, read, end, ops } = await rig(t);
  const made = (op) => ops(op).length;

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
  await until(() => made("release") > 0, "the last sub-agent released the session");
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
  assert.ok(await callersKept());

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
  const { lifecycle, goto, read, end, callersKept } = await rig(t, { tabs: null });
  await goto(undefined, HOME);
  await goto("child-a", A);
  const open = chrome.addresses();
  assert.deepEqual(open, [A], "one tab for the run");
  await goto("child-b", B);
  assert.equal(chrome.addresses().length, open.length, "another sub-agent opens no tab");
  for (const who of ["child-a", "child-b", undefined]) assert.equal(await read(who), B, `${who ?? "the lead"} reads the page the last one opened`);
  assert.deepEqual([lifecycle.childBegan, lifecycle.childEnded], [[], []], "the browser hears of no sub-agent");
  await end("child-a");
  assert.equal(chrome.addresses().length, open.length);
  assert.equal(await read("child-b"), B);
  assert.equal(await callersKept(), false, "the session's record names no caller");
});

const finals = (entries) => entries.filter((entry) => entry.kind === BROWSER_CHARGED && entry.data.final).map((entry) => entry.data);

/** Each final charge has one settled request on the run's ledger, including charges made outside a call. */
function booked(entries) {
  const key = (entry) => `${entry.conversationId}/${entry.data.turn}`;
  const settled = new Set(entries.filter((entry) => entry.kind === "runner.turn").map(key));
  return entries.filter((entry) => entry.kind === "runner.request" && entry.data.tool === "browser" && entry.data.ref?.endsWith("/final") && settled.has(key(entry))).map((entry) => entry.data.ref);
}

async function endedOnce(run, reasons) {
  const entries = await run.entries();
  const ended = entries.filter((entry) => entry.kind === BROWSER_SESSION_ENDED).map((entry) => entry.data);
  const created = run.ops("create");
  assert.deepEqual(ended.map((row) => row.release_reason), reasons);
  assert.equal(created.length, reasons.length);
  assert.equal(new Set(created.map((row) => row.id)).size, reasons.length);
  assert.deepEqual(run.ops("release").map((row) => row.id), created.map((row) => row.id));
  assert.deepEqual(run.ops("release-noop"), []);
  assert.deepEqual(run.ops("profile"), reasons.map(() => ({ op: "profile", pointer: "saved-context", save: true })));
  assert.deepEqual(ended.map((row) => row.provider_session_id), created.map((row) => row.id));
  assert.deepEqual(finals(entries).map(({ tag, at }) => [tag, at]), ended.map(({ tag, ended_at }) => [tag, ended_at]));
  assert.deepEqual(booked(entries), finals(entries).map(browserChargeRef));
  for (const { tag, started_at, ended_at } of ended) {
    const charges = entries.filter((entry) => entry.kind === BROWSER_CHARGED && entry.data.tag === tag);
    const billedMs = charges.reduce((sum, { data }) => sum + Math.round(data.seconds * 1000), 0);
    assert.equal(billedMs, Math.max(60_000, Date.parse(ended_at) - Date.parse(started_at)), "one session lifetime including the vendor minimum");
  }
  assert.deepEqual(run.verified.mock.calls.map(({ arguments: args }) => args[2]), ended.map((row) => Date.parse(row.ended_at)));
  for (const save of run.verified.mock.calls) assert.equal(await save.result, true);
}

for (const cli of ["codex", "claude-agent"]) {
  for (const reason of ["idle", "tool"]) {
    test(`${cli} releases on ${reason} while the lead works and the next sub-agent opens a new session on the saved sign-in`, { timeout: 30_000 }, async (t) => {
      const run = await rig(t, { cli, idle: reason === "idle" ? 0.3 : 10 });
      await run.goto("child-a", A);
      const lastCall = Date.now();
      await run.goto("child-b", B);
      assert.equal(run.ops("create").length, 1);
      await run.end("child-a");
      if (reason === "tool") await run.call("child-b", "browser_release", {});
      await until(async () => booked(await run.entries()).length === 1, "the release was charged during the turn", 2_000);
      if (reason === "idle") assert.ok(Date.now() - lastCall >= 300, "the idle window elapsed");
      await endedOnce(run, [reason]);

      const previous = chrome;
      await run.goto("child-c", HOME);
      assert.notEqual(chrome, previous);
      assert.deepEqual(chrome.addresses(), ["about:blank", HOME].sort());
      assert.equal(await run.read("child-c"), HOME);
      assert.equal(run.ops("create").length, 2);
      await run.call("child-c", "browser_release", {});
      await until(async () => booked(await run.entries()).length === 2, "the second session ended during the turn", 2_000);
      await endedOnce(run, [reason, "tool"]);
      await run.finish();
      await endedOnce(run, [reason, "tool"]);
    });
  }

  test(`${cli} waits for a saving session to end without reusing its tabs`, { timeout: 30_000 }, async (t) => {
    const run = await rig(t, { cli, hold: true });
    await run.goto("child-a", A);
    await run.goto("child-b", B);
    await run.call(undefined, "browser_release", {});
    await until(run.asked, "the provider received the release", 2_000);
    const previous = chrome;
    const next = run.goto("child-c", HOME);
    const creating = async () => (await run.harness.snapshot(sessions, ROOT_CONVERSATION_ID, ctx)).sessions[1]?.state === "creating";
    try {
      await Promise.race([until(creating, "the replacement waited for the saver"), next.then(() => assert.fail("the old saver still holds the session"))]);
      assert.equal(run.ops("create").length, 1);
      assert.deepEqual(previous.addresses(), ["about:blank", A, B].sort());
    } finally {
      run.unblock();
      await next;
    }
    assert.notEqual(chrome, previous);
    assert.equal(await run.read("child-c"), HOME);
    await run.finish();
    await endedOnce(run, ["tool", "close"]);
  });

  test(`${cli} closes the runner during a tool release and ends the session once`, { timeout: 30_000 }, async (t) => {
    const run = await rig(t, { cli, hold: true });
    await run.goto("child-a", A);
    await run.call("child-a", "browser_release", {});
    await until(run.asked, "the provider received the release before shutdown", 2_000);
    const draining = Promise.withResolvers();
    run.lifecycle.beforeRelease.unshift(() => draining.resolve());
    const closing = run.runner.close();
    await draining.promise;
    run.unblock();
    await closing;
    await endedOnce(run, ["tool"]);
  });
}

test("a CLI claim runs other background work once and only after all beforeResume hooks finish", { timeout: 30_000 }, async (t) => {
  const events = [];
  const task = defineTask({
    name: "test.background", version: 1, initial: () => ({ phase: "work" }),
    phases: {
      work: async (_task, runtime, context) => {
        events.push("work");
        await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: {} } }), context);
      },
    },
  });
  const run = await rig(t, { grants: ["read"], setup: ({ registry }, lifecycle) => {
    registry.install(defineExtension({ name: "test", tasks: [task] }));
    lifecycle.register.beforeResume(async (harness) => {
      const root = await harness.root(ctx);
      await root.commit((tx) => tx.createTask(task, {}, { ownership: { kind: "conversation" }, conversationId: root.id, background: true }), ctx);
    });
    lifecycle.register.beforeResume(async () => {
      await new Promise((resolve) => setImmediate(resolve));
      events.push("ready");
    });
  } });
  await until(() => events.includes("work"), "the background task ran during the turn", 2_000);
  await run.finish();
  assert.deepEqual(events, ["ready", "work"]);
});
