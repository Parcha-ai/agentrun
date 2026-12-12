import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { BROWSER_CHARGED, BROWSER_UNHELD_OWED, browserSpend } from "../dist/browser-cost.js";
import { BROWSERS_UNHELD } from "../dist/timeline/index.js";
import { scratch, toolLedger } from "./support.mjs";

const T0 = Date.UTC(2026, 10, 5, 12);
const iso = (ms) => new Date(ms).toISOString();
const price = { usdPerHour: 0.12, minimumS: 60 };
const docs = { Inventory: "inventory", Sessions: "sessions" };
const inventory = (rows) => ({ snapshot: async () => ({ rows }) });

function paidTrace(ledger, events, claim) {
  return {
    async admit(request) {
      events.push([claim, "admit", request]);
      return ledger.admit({ ...request, id: `${claim}:${request.id}` });
    },
    async settle(id, usd, options) {
      events.push([claim, "settle", id, usd, options]);
      return ledger.settle(`${claim}:${id}`, usd, options);
    },
  };
}

function trace(t, row) {
  if (process.env.BROWSER_COST_TRACE) t.diagnostic(`browser-cost-trace ${JSON.stringify(row)}`);
}

for (const activeTag of ["a", "b"]) {
  test(`two browser tags keep reserve and carried order with ${activeTag} active first`, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: T0 });
    const ledger = await toolLedger(1);
    const events = [];
    const spend = browserSpend("browserbase", price, 0, async () => {}, (line) => assert.fail(line), { paid: paidTrace(ledger, events, "claim") });
    const person = await spend.personTime("first person's time", 10, { tag: activeTag, from: T0 });
    assert.ok("drop" in person);
    t.after(async () => { person.drop(); await spend.ledgerIdle(); });
    const rows = {
      b: { tag: "b", conversationId: 1, state: "live", resourceId: "vendor-b" },
      a: { tag: "a", conversationId: 1, state: "live", resourceId: "vendor-a" },
    };
    await spend.reopened({ snapshot: async (doc) => doc === docs.Inventory ? { rows } : { sessions: [
      { tag: "a", spent: { chargedThrough: iso(T0 - 60_000) } },
      { tag: "b", spent: { chargedThrough: iso(T0 - 30_000) } },
    ] } }, docs, ctx);
    t.mock.timers.setTime(T0 + 30_000);
    spend.carry("a", 5);
    spend.carry("b", 7);
    await spend.ledgerIdle();

    const admitted = events.filter((event) => event[1] === "admit").map((event) => event[2]);
    const reserves = admitted.filter((step) => step.name === "this browser session's reserve");
    const carried = admitted.filter((step) => step.name === "a person's time in the browser");
    assert.deepEqual(reserves.map(({ tag, holdUsd }) => [tag, Math.round(holdUsd * 1e6)]), [["b", 4000], ["a", 5000]]);
    assert.deepEqual(carried.map(({ tag }) => tag), ["a", "b"]);
    const before = ledger.heldUsd();
    const capped = spend.capped({ execute: async () => ({ sent: true }) });
    assert.deepEqual(await capped.execute({}, { conversationId: 1, callId: "read-both" }, ctx), { sent: true });
    assert.equal(events.find((event) => event[2]?.name === "this browser call")[2].holdUsd, 0.007267, "60 s over two tags minus 22 s already held, plus two 90 s stretches");
    const boundary = events.length;
    spend.watch({ observeCommits: (observe) => observe.advance({ changes: [
      { type: "document", kind: "change", record: { kind: "browser.inventory" }, value: { rows: {} } },
    ] }) });
    await spend.ledgerIdle();
    assert.deepEqual(events.slice(boundary).map((event) => event.slice(1)), [...reserves, ...carried].map(({ id }) => ["settle", id, 0, { givenBack: true }]), "reserve give-backs follow reserve creation, then carried give-backs follow carry creation");
    assert.ok(ledger.heldUsd() > 0, "the active handle still owns its hold after inventory removal");
    person.drop();
    await spend.ledgerIdle();
    assert.equal(ledger.heldUsd(), 0);
    trace(t, { activeTag, before, events, held: ledger.heldUsd(), spent: ledger.spentUsd() });
  });
}

test("an owed release books exactly once across claims", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const file = join(await scratch(t), "browser.sqlite");
  const ledger = await toolLedger(1);
  const events = [];
  const id = "vendor-owed";
  const session = { id, tag: "ar-first-1-1", createdAt: iso(T0 - 600_000) };
  const open = () => openNodeSqliteStorage(file).then((storage) => Harness.open(storage, { models: createModels(), registry: createRegistry() }, ctx));
  const entriesOf = async (harness) => (await (await harness.conversation(ROOT_CONVERSATION_ID, ctx)).entries({ order: "ascending" }, 50, undefined, ctx)).items
    .filter(({ kind }) => [BROWSER_UNHELD_OWED, BROWSER_CHARGED, BROWSERS_UNHELD].includes(kind))
    .map(({ kind, data }) => ({ kind, data }));
  const first = await open();
  let running = true;
  try {
    await first.root(ctx, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
    const spend = browserSpend("browserbase", price, 0, async () => {}, undefined, { paid: paidTrace(ledger, events, "first") });
    spend.watch(first);
    const started = Promise.withResolvers();
    const land = Promise.withResolvers();
    const gated = {
      conversation: first.conversation.bind(first),
      commit: async (body, context) => {
        started.resolve();
        await land.promise;
        return first.commit(body, context);
      },
    };
    const stopped = assert.rejects(spend.letGo(gated, async ({ releasing }) => {
      await releasing(session);
      events.push(["first", "vendor-release", id]);
      running = false;
      throw new Error("claim lost before writing the charge");
    }, ctx), /claim lost before writing the charge/);
    await started.promise;
    try {
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(events, [], "the vendor has not been called while the owed write is blocked");
    } finally {
      land.resolve();
      await stopped;
    }
    assert.deepEqual((await entriesOf(first)).map(({ kind }) => kind), ["agentrun.browser_unheld_owed"]);
    assert.equal(ledger.spentUsd(), 0);
  } finally {
    await first.close(ctx);
  }

  let rows;
  for (const claim of ["second", "third"]) {
    const harness = await open();
    try {
      const spend = browserSpend("browserbase", price, 0, async () => {}, undefined, { paid: paidTrace(ledger, events, claim) });
      spend.watch(harness);
      await spend.reopened({ ...inventory({}), conversation: harness.conversation.bind(harness) }, docs, ctx);
      await spend.recoverOwed(harness, {
        running: async (asked) => { events.push([claim, "vendor-status", asked]); return running; },
        close: async (asked) => { events.push([claim, "vendor-release", asked]); running = false; },
      }, ctx);
      await spend.ledgerIdle();
      rows = await entriesOf(harness);
      assert.deepEqual(rows.map(({ kind }) => kind), ["agentrun.browser_unheld_owed", "agentrun.browser_charged", "agentrun.browsers_unheld"], "the stopped session is charged and said once");
      assert.deepEqual(rows[1].data, { tool: "browser", charged_by: "browserbase", call: null, tag: `unheld:${id}`, conversation: ROOT_CONVERSATION_ID, at: iso(T0), final: true, usd: 0.02, seconds: 600 });
      assert.equal(ledger.spentUsd(), 0.02);
      assert.equal(ledger.heldUsd(), 0);
    } finally {
      await harness.close(ctx);
    }
  }
  assert.deepEqual(events.filter((event) => event[1] === "vendor-release"), [["first", "vendor-release", id]]);
  assert.deepEqual(events.filter((event) => event[1] === "settle").map(([claim, , , usd]) => [claim, usd]), [["second", 0.02]]);
  assert.deepEqual(events.filter((event) => event[1] === "admit").map((event) => event[2].ref), [`browser:unheld:${id}/final`, `browser:unheld:${id}/final`]);
  trace(t, { rows, events, held: ledger.heldUsd(), spent: ledger.spentUsd() });
});

test("a delayed release's charge starts booking before its inventory drop gives the hold back", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const ledger = await toolLedger(1);
  const events = [];
  const spend = browserSpend("browserbase", price, 0, async () => {}, (line) => assert.fail(line), { paid: paidTrace(ledger, events, "claim") });
  let publish;
  spend.watch({ observeCommits: (observer) => { publish = (changes) => observer.advance({ changes }); } });
  const tag = "ar-late-1-1";
  const row = (rows) => ({ type: "document", kind: "change", record: { kind: "browser.inventory" }, value: { rows } });
  publish([row({ [tag]: { tag, conversationId: 1, state: "releasing", resourceId: null } })]);
  await spend.ledgerIdle();
  const [hold] = events;
  assert.equal(hold[2].name, "this browser session's delayed release");
  assert.equal(Math.round(hold[2].holdUsd * 1e6), 5000, "60 s create deadline and 90 s release stretch");
  const charged = { tool: "browser", charged_by: "browserbase", call: null, tag, conversation: 1, at: iso(T0 + 90_000), final: true, usd: 0.003, seconds: 90 };
  const openings = [];
  const call = spend.capped({ execute: async () => {
    publish([row({}), { type: "entry", value: { kind: BROWSER_CHARGED, data: charged } }]);
    await spend.opening({ conversationId: 1, tag: "ar-next-1-2", commit: async (write) => write({ appendEntry: async (_cid, value) => openings.push(value) }) });
  } });
  await call.execute({}, { conversationId: 1, callId: "next-call" }, ctx);
  await spend.ledgerIdle();
  assert.equal(events.find((event) => event[2]?.ref)[2].ref, `browser:${tag}@${charged.at}/final`);
  assert.equal(openings[0].data.held_usd, 0.006, "the final charge takes from its old reserve, leaving the other call's hold intact");
  assert.deepEqual(events.filter((event) => event[1] === "settle" && event[2] === hold[2].id), [["claim", "settle", hold[2].id, 0, { givenBack: true }]]);
  assert.equal(ledger.heldUsd(), 0);
  assert.equal(ledger.spentUsd(), 0.003);
  trace(t, { charged, openings, events, held: ledger.heldUsd(), spent: ledger.spentUsd() });
});

for (const usdPerHour of [null, 0]) {
  test(`an unheld release records ${usdPerHour === null ? "unknown cost" : "a free notice with no charge"}`, async (t) => {
    const ledger = await toolLedger(1);
    const events = [];
    const rows = [];
    let observe;
    const journal = {
      observeCommits: (observer) => { observe = observer; },
      conversation: async () => undefined,
      commit: async (write) => {
        const changes = [];
        await write({ appendEntry: async (_cid, value) => changes.push({ type: "entry", value }) });
        rows.push(...changes.map(({ value }) => value));
        observe.advance({ changes });
      },
    };
    const spend = browserSpend("faux-browser", { usdPerHour, minimumS: 60 }, 0, async () => {}, () => {}, { paid: paidTrace(ledger, events, "claim") });
    spend.watch(journal);
    const released = { id: "vendor-unheld", tag: "ar-run-1-1", createdAt: iso(T0 - 600_000) };
    await spend.unheld(journal, { released: [released], failed: [], creating: [] }, ctx, iso(T0));
    await spend.ledgerIdle();
    assert.equal(ledger.heldUsd(), 0);
    if (usdPerHour === null) {
      assert.deepEqual(rows.map(({ kind }) => kind), [BROWSER_CHARGED, BROWSERS_UNHELD]);
      assert.deepEqual([rows[0].data.usd, rows[0].data.seconds, events[1][3]], [null, 600, null]);
    } else {
      assert.deepEqual(rows.map(({ kind }) => kind), [BROWSERS_UNHELD]);
      assert.deepEqual(events, []);
    }
    trace(t, { usdPerHour, rows, events, held: ledger.heldUsd(), spent: ledger.spentUsd() });
  });
}
