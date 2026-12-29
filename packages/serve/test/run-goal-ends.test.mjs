// A run the server keeps going, from its first end to its last, as its host hears of it; and the ends that are none: a
// question to the person, and a cancel while the end is read.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { goalRowId } from "../dist/store/goal-row.js";
import { GOAL_OPENS } from "../dist/run-wakes.js";
import { server as serverOf } from "./goes-on-support.mjs";
import { messages } from "./run-wake-tool-support.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { follow, scratch } from "./support.mjs";
import { PRIVATE_OK, receiver } from "./webhook-support.mjs";

/** The server of goes-on-support.mjs, on the store this run of the file is for. */
const server = async (...given) => {
  await serverStoreOnTarget();
  return serverOf(...given);
};

const told = (hook, run) => hook.got.map(({ body }) => JSON.parse(body)).filter(({ type, data }) => type === "run.ended" && data.run_id === run).map(({ data }) => [data.status, data.goes_on]);
const until = async (check, what) => { for (let i = 0; !(await check()); i++) { assert.ok(i < 1_800, what); await new Promise((resolve) => setTimeout(resolve, 50)); } };

test("not yet, then done: the server's wake brings the second turn, the first end's notice says that the run goes on, the last one's does not", { timeout: 150_000 }, async (t) => {
  const hook = await receiver(t);
  const { api, store, start, answers, reads, asked } = await server(t, { answer: "not_yet", reason: "The list is old." }, PRIVATE_OK);
  assert.equal((await api("PUT", "/settings/webhook", { url: hook.url })).status, 201);
  const run = await start("keeper");
  await until(() => asked().length === 1, "the first end is read");
  await until(async () => (await answers(run)).length === 1, "its answer is on the record");
  reads({ answer: "done", reason: "The list is new." });
  await until(async () => (await answers(run)).length === 2, "the second turn's end is read");
  await until(() => told(hook, run).length === 2, "two notices");
  assert.deepEqual(told(hook, run), [["completed", true], ["completed", undefined]]);
  assert.deepEqual((await answers(run)).map(({ answer }) => answer), ["not_yet", "done"]);
  const [, second] = await messages(api, run, 2);
  assert.ok(second.startsWith(GOAL_OPENS) && second.includes("The list is old."), second);
  const now = (await api("GET", `/runs/${run}`)).body;
  assert.deepEqual([now.status, now.goes_on, now.wake], ["completed", undefined, undefined]);
  assert.equal((await store.triggers.get(goalRowId(run))).enabled, false);
});

for (const times of [1, 2]) test(`a runner lost ${times === 1 ? "once" : "twice"} in the middle of a turn: the turn is finished, its end is read, and the run goes on`, { timeout: 150_000 }, async (t) => {
  const go = join(await scratch(t), "go");
  const waits = () => (existsSync(`${go}.waits`) ? readFileSync(`${go}.waits`, "utf8").length : 0);
  const { api, crashRunner, start, answers, reads, asked } = await server(t, { answer: "not_yet", reason: "The list is old." }, {
    runnerTiming: { leaseMs: 5_000, renewEveryMs: 1_000, stopMarginMs: 1_000, pollMs: 20, commandPollMs: 30 },
  });
  const run = await start("keeper", { more: `\nWait for ${go}` });
  for (let lost = 1; lost <= times; lost++) {
    await until(() => waits() === lost, `request ${lost} of the turn is out`);
    await crashRunner();
  }
  await until(() => waits() === times + 1, "the next runner asks again");
  assert.equal(asked().length, 0, "no end was read while the turn was open");
  writeFileSync(go, "");
  await until(async () => (await answers(run)).length === 1, "the turn's end is read");
  reads({ answer: "done", reason: "The list is new." });
  await until(async () => (await answers(run)).length === 2, "the server's wake brought a second turn");
  assert.deepEqual((await answers(run)).map(({ answer }) => answer), ["not_yet", "done"]);
  assert.ok((await messages(api, run, 2))[1].startsWith(GOAL_OPENS));
  await follow(api, run, ["completed"], { deadlineMs: 20_000 });
  const { rows } = (await api("GET", `/runs/${run}/timeline`)).body;
  assert.equal(rows.filter((row) => JSON.stringify(row).includes("Resumed after its runner")).length, times);
});

test("a turn that ends on a question to the person is not read, and sets no wake", { timeout: 90_000 }, async (t) => {
  const { api, start, answers, closes, asked } = await server(t, { answer: "not_yet", reason: "x" });
  const run = await start("asker", { tools: ["wake", "ask_person"], more: `\nCalls [["ask_person",{"question":"Which list?"}]]` });
  await until(async () => (await api("GET", `/runs/${run}`)).body.pending?.kind === "question", "it waits on its person");
  assert.deepEqual([asked().length, (await answers(run)).length, closes.filter(({ wake }) => wake).length], [0, 0, 0]);
  assert.equal((await api("GET", `/runs/${run}`)).body.goes_on, undefined);
});

test("a cancel while the reader reads ends the run cancelled, with no wake", { timeout: 90_000 }, async (t) => {
  const { api, store, start, answers, asked } = await server(t, { answer: "not_yet", reason: "x", hold: join(await scratch(t), "never") });
  const run = await start("keeper");
  await until(() => asked().length === 1, "the end is being read");
  assert.ok((await api("POST", `/runs/${run}/cancel`)).status < 300);
  await follow(api, run, ["cancelled"], { deadlineMs: 20_000 });
  assert.equal((await answers(run)).length, 0);
  assert.equal(await store.triggers.get(goalRowId(run)), undefined);
});
