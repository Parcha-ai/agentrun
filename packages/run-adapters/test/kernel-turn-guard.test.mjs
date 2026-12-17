import assert from "node:assert/strict";
import { test } from "node:test";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { runCap, TOOL_SESSION, CapRefused } from "../dist/kernel/cap/index.js";

const model = { id: "m", api: "openai", price: { input: 1, output: 0 }, outputCeiling: 100, chargedBy: "provider" };
const step = (name, holdUsd) => ({ id: name, name, tool: name, holdUsd, basis: "quoted" });
const first = { guardUsd: 1000, spentUsd: 998, heldUsd: 1, earlierUsd: 0, earlierHeldUsd: 0 };

test("learning can draw on its own ceiling while the user cap and active stops still bind", async () => {
  let learning = false, stopped = false, capUsd = 400, spentUsd = 400;
  const cap = runCap({
    sessions: memorySessionStore(), capUsd: () => capUsd, modelOf: () => model,
    learningCeilingUsd: cap => learning ? cap * 3 : cap,
    turnBudget: async () => {
      if (stopped) throw new Error("stopped");
      return { ...first, spentUsd, heldUsd: 0 };
    },
  });
  const ask = turn => cap.before({ key: "main", turn, model: "m", inputTokensMax: 100, outputTokensAsked: 10 });
  assert.ok((await ask(1)).refuse);
  learning = true;
  assert.equal((await ask(2))?.refuse, undefined);
  spentUsd = 1200;
  assert.ok((await ask(3)).refuse);
  spentUsd = 400;
  learning = false;
  assert.ok((await ask(4)).refuse);
  learning = true;
  capUsd = 1001;
  await assert.rejects(ask(5), /Invalid turn budget/);
  capUsd = 400;
  stopped = true;
  await assert.rejects(ask(6), /stopped/);
});

for (const name of ["tool", "browser", "compute"]) {
  test(name + " checks turn room at every admission with no explicit cap", async () => {
    const sessions = memorySessionStore();
    let turn = first;
    const cap = runCap({ sessions, capUsd: () => undefined, modelOf: () => model, turnBudget: async () => turn });
    const tools = await cap.tools(await sessions.open(TOOL_SESSION));
    await assert.rejects(tools.admit(step(name, 1.000001)), CapRefused);
    await tools.admit(step(name + "2", 1));
    await tools.settle(name + "2", 1);
    turn = { ...turn, spentUsd: 999 };
    await assert.rejects(tools.admit(step(name + "3", 0.000001)), CapRefused);
  });
}

test("a model request checks the same guard as a tool, even after a cap raise", async () => {
  const sessions = memorySessionStore();
  let capUsd = 2;
  let turn = { ...first, spentUsd: 2, heldUsd: 0 };
  const cap = runCap({ sessions, capUsd: () => capUsd, modelOf: () => model, turnBudget: async () => turn });
  const ask = (n) => cap.before({ key: "main", turn: n, model: "m", inputTokensMax: 100, outputTokensAsked: 10 });
  assert.ok((await ask(1)).refuse);
  capUsd = 5;
  assert.equal((await ask(2))?.refuse, undefined);
  turn = { ...first, spentUsd: 1000, heldUsd: 0 };
  capUsd = undefined;
  const next = runCap({ sessions, capUsd: () => capUsd, modelOf: () => model, turnBudget: async () => turn });
  assert.ok((await next.before({ key: "main", turn: 3, model: "m", inputTokensMax: 100, outputTokensAsked: 10 })).refuse);
});

test("a certified new turn leaves past spend on the run and admits under its own guard", async () => {
  const sessions = memorySessionStore();
  const turn = { guardUsd: 1000, spentUsd: 0, heldUsd: 0, earlierUsd: 999, earlierHeldUsd: 0 };
  let capUsd;
  const cap = runCap({ sessions, capUsd: () => capUsd, modelOf: () => model, turnBudget: async () => turn });
  const tools = await cap.tools(await sessions.open(TOOL_SESSION));
  await tools.admit(step("first", 999));
  await tools.settle("first", 999);
  capUsd = 1000;
  await assert.rejects(tools.admit(step("second", 2)), CapRefused);
  capUsd = undefined;
  await tools.admit(step("third", 2));
  await tools.settle("third", 2);
  await assert.rejects(tools.admit(step("fourth", 999)), CapRefused);
});

test("120001 micros of room at 2x admits at most 60000 provider micros", async () => {
  const sessions = memorySessionStore();
  const cap = runCap({
    sessions, capUsd: () => 0.120001, rateOf: () => 2, modelOf: () => model,
    turnBudget: async () => ({ ...first, heldUsd: 0, spentUsd: 0 }),
  });
  const tools = await cap.tools(await sessions.open(TOOL_SESSION));
  await assert.rejects(tools.admit(step("above", 0.060001)), CapRefused);
  await tools.admit(step("exact", 0.060000));
  await tools.settle("exact", 0.060000);
});

test("a local flight and an unrelated bound of the same amount consume separate room", async () => {
  const sessions = memorySessionStore();
  let turn = { ...first, heldUsd: 0 };
  const cap = runCap({ sessions, capUsd: () => undefined, modelOf: () => model, turnBudget: async () => turn });
  const tools = await cap.tools(await sessions.open(TOOL_SESSION));
  await tools.admit({ ...step("first", 1), hold: true });
  const request = (await sessions.read(TOOL_SESSION)).find(r => r.kind === "runner.request");
  turn = { ...turn, heldUsd: 1 };
  await assert.rejects(tools.admit(step("no-room", 1)), CapRefused);
  turn = { ...turn, heldByFlight: { [JSON.stringify([TOOL_SESSION, request.data.turn])]: 1 } };
  await tools.admit(step("fits", 1));
});

test("unpriced requests cannot spend past an exhausted guard or cap", async () => {
  for (const capUsd of [undefined, 1000]) {
    const cap = runCap({ sessions: memorySessionStore(), capUsd: () => capUsd, modelOf: () => undefined,
      turnBudget: async () => ({ ...first, spentUsd: 999, heldUsd: 1 }) });
    const answer = await cap.before({ key: "main", turn: 1, model: "unknown", inputTokensMax: 100, outputTokensAsked: 10 });
    assert.ok(answer?.refuse);
  }
});

test("a missing model price alone never refuses a protected request, but a stop still blocks it", async () => {
  const sessions = memorySessionStore();
  let stopped = false;
  const cap = runCap({ sessions, capUsd: () => undefined, modelOf: () => undefined, turnBudget: async () => {
    if (stopped) throw new Error("run stopped");
    return first;
  } });
  const ask = (turn) => cap.before({ key: "main", turn, model: "unknown", inputTokensMax: 100, outputTokensAsked: 10 });
  assert.equal((await ask(1))?.refuse, undefined);
  stopped = true;
  await assert.rejects(ask(2), /run stopped/);
});

test("a request waits for the matching saved flight but still counts unrelated saved holds", async () => {
  const sessions = memorySessionStore();
  let turn = { ...first, heldUsd: 0 };
  const checked = Promise.withResolvers();
  let reads = 0;
  const cap = runCap({ sessions, capUsd: () => undefined, modelOf: () => model, turnBudget: async () => {
    if (++reads === 2) checked.resolve();
    return turn;
  } });
  const tools = await cap.tools(await sessions.open(TOOL_SESSION));
  await tools.admit(step("first", 1));
  const request = (await sessions.read(TOOL_SESSION)).find(r => r.kind === "runner.request");
  const id = JSON.stringify([TOOL_SESSION, request.data.turn]);
  turn = { ...turn, heldUsd: 2, heldByFlight: { [id]: 1, unrelated: 1 } };
  const waiting = tools.admit(step("second", 1));
  await checked.promise;
  turn = { ...turn, heldUsd: 1, heldByFlight: { unrelated: 1 } };
  await tools.settle("first", 0);
  await waiting;
  assert.ok(reads >= 3);
  await tools.settle("second", 0);
  await assert.rejects(tools.admit(step("still held", 1.000001)), CapRefused);
});

test("a runner booking keeps its own private id on the paid journal request", async () => {
  const sessions = memorySessionStore();
  const cap = runCap({ sessions, capUsd: () => undefined, modelOf: () => model, turnBudget: async () => first });
  const tools = await cap.tools(await sessions.open(TOOL_SESSION));
  await tools.admit({ ...step("first", 1), ledgerId: "booked-step" });
  await tools.settle("first", 1);
  const requests = (await sessions.read(TOOL_SESSION)).filter(entry => entry.kind === "runner.request");
  assert.deepEqual(requests.map(r => r.data.ledgerId), ["booked-step"]);
});
