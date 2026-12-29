// The run's host stops it by its own decision and writes to it in its own words (`by_host`: a stop, a message, a start's
// input): none of it is the person's. The goal stays what they wrote, and the count of the server's wakes does not start
// anew; a stop without the word is a person's, whenever it comes.
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { goalOf, keptOf } from "../dist/going-on.js";
import { inputOf } from "../dist/runner/goal-reader.js";
import { goalRowId } from "../dist/store/goal-row.js";
import { GOAL, runEntries, server } from "./goes-on-support.mjs";
import { messages } from "./run-wake-tool-support.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { scratch } from "./support.mjs";

const MIN = 60_000, HOUR = 60 * MIN;
const T = Date.parse("2026-12-29T10:00:00Z");
let id = 0;
const row = (kind, data, model) => ({ id: ++id, kind, data, ...(model ? { model } : {}) });
const said = (text, at) => row("agentrun.message", { role: "person", text, at });
const woken = (at) => row("agentrun.input", { origin: { kind: "trigger", trigger_id: "trg_1", source: "schedule", owner: false } }, [{ role: "user", content: "The server woke you.", timestamp: at }]);
const over = () => row("agentrun.end", { state: "ended" });
const stop = (byHost) => row("agentrun.end", { state: "stopped", summary: "stopped by a person", outcome: "stopped", ...(byHost ? { byHost } : {}) });
const aside = (host = [], stopped = 0) => ({ stopped, host: new Set(host.map((entry) => entry.id)) });
const texts = (goal) => goal && [goal.goal.map(({ text }) => text), goal.before.map(({ text }) => text)];

test("a host's stop and a host's message leave the goal as it was; a person's stop ends it, before the host's, after it or at rest", () => {
  const first = said("Tidy the shed.", T), resume = said("Go on, please.", T + HOUR);
  const journal = [first, stop(true), resume];
  assert.deepEqual(texts(goalOf(journal, aside([resume]))), [["Tidy the shed."], []]);
  assert.deepEqual(texts(goalOf([first, stop(), resume], aside([resume]))), undefined, "a stop without the word");
  assert.deepEqual(texts(goalOf(journal, aside([resume], T + 2 * MIN))), undefined, "a person's, on the run the host had stopped");
  assert.deepEqual(texts(goalOf([...journal, said("Only the shelves.", T + 2 * HOUR)], aside([resume], T + 2 * MIN))), [["Only the shelves."], ["Tidy the shed."]]);
  assert.deepEqual(texts(goalOf([first], aside([first]))), undefined, "a start in the host's words");
});

test("neither a host's stop nor its message starts the counts of the server's wakes anew, nor hides from the reader what it said before; a person's word does", () => {
  const notYet = (at, reason) => row("agentrun.going_on", { answer: "not_yet", at, nearer: false, model: "m", reason });
  const twice = [said("Tidy the shed.", T), notYet(T, "The shelves are full."), over(), woken(T), notYet(T + MIN, "The floor is wet."), stop(true), woken(T + 6 * MIN)];
  const word = said("Go on, please.", T + 7 * MIN);
  const entries = [...twice, word];
  const seen = (host) => { const kept = keptOf(entries, aside(host), "trg_1"); return [kept.row, kept.idle, ["shelves", "floor"].filter((one) => inputOf({ goal: goalOf(entries, aside(host)), aside: aside(host), entries, said: "x", now: T + HOUR, redact: (text) => text }).includes(one))]; };
  assert.deepEqual(seen([word]), [2, 2, ["shelves", "floor"]]);
  assert.deepEqual(seen([]), [0, 0, []]);
});

const until = async (check, what) => { for (let i = 0; !(await check()); i++) { assert.ok(i < 1_800, what); await new Promise((resolve) => setTimeout(resolve, 50)); } };
/** A run at work in its first turn, held there until `go` exists. */
async function working(t, given, options) {
  const go = join(await scratch(t), "go");
  await serverStoreOnTarget();
  const made = await server(t, given, options);
  const run = await made.start("keeper", { more: `\nWait for ${go}` });
  await until(() => existsSync(`${go}.waits`), "the turn is at work");
  // A read says stopped a moment before the stop's end is written: at rest means both.
  const read = async () => (await made.api("GET", `/runs/${run}`)).body;
  return { ...made, run, go, read, stopped: () => until(async () => (await made.store.runs.get(run)).endedAt !== null && (await read()).pending?.kind === "stopped", "the run stands stopped"), stop: (query = "", headers) => made.api("POST", `/runs/${run}/stop${query}`, undefined, headers), write: (body) => made.api("POST", `/runs/${run}/messages`, body) };
}
const RESUME = { content: "The pause is over: go on.", goal: { by_host: true } };

test("stopped by its host and written to by it, a run's end is read against the person's own words, and the wake repeats them alone", { timeout: 150_000 }, async (t) => {
  const { api, run, go, stop: end, stopped, write, answers, asked, reads } = await working(t, { answer: "not_yet", reason: "The list is old." });
  assert.equal((await end("?by_host=true", { "agentrun-caller": "person" })).status, 403);
  assert.equal((await end("?by_host=yes")).status, 422);
  assert.deepEqual([(await end("?by_host=true")).body.stopped, asked().length], [true, 0]);
  await stopped();
  writeFileSync(go, "");
  assert.equal((await write(RESUME)).status, 202);
  await until(async () => (await answers(run)).length === 1, "the end is read");
  reads({ answer: "done", reason: "The list is new." });
  await until(async () => (await answers(run)).length === 2, "the wake's turn is read");
  for (const { messages: given } of asked()) {
    const goal = JSON.stringify(given).split("THE SERVER SAYS")[0];
    assert.ok(goal.includes(GOAL) && !goal.includes("The pause is over") && !goal.includes("BEFORE THE PERSON STOPPED"), goal);
  }
  const wake = (await messages(api, run, 3))[2];
  assert.ok(wake.includes(GOAL) && !wake.includes("The pause is over"), wake);
});

for (const when of ["as the run stands stopped by its host", "with the host's own stop still at work"]) {
  test(`a person's stop ${when} ends the goal: the host's message is answered, and nothing goes on`, { timeout: 150_000 }, async (t) => {
    const { store, run, go, stop: end, stopped, write, read, answers, asked } = await working(t, { answer: "not_yet", reason: "x" });
    if (when.startsWith("as")) {
      await end("?by_host=true");
      await stopped();
      assert.equal((await end()).body.stopped, false);
    } else {
      await Promise.all([end("?by_host=true"), end()]);
      await stopped();
    }
    writeFileSync(go, "");
    assert.equal((await write(RESUME)).status, 202);
    await until(async () => (await read()).status === "completed", "the host's message is answered");
    assert.deepEqual([asked().length, (await answers(run)).length], [0, 0]);
    assert.notEqual((await store.triggers.get(goalRowId(run)))?.enabled, true);
    assert.equal((await read()).goes_on, undefined);
  });
}

// The runner hears of no row written and polls for none: only a read of its own finds the stop, as it closes, or as its
// loop takes up a run whose runner was lost (the stop written once the claim's first delivery had read its rows).
for (const when of ["as its runner closes", "with its runner lost, before the next one's turn"]) for (const by of ["host", "person"]) {
  test(`a stop by the run's ${by} taken ${when} ${by === "host" ? "leaves the goal" : "ends the goal"}`, { timeout: 90_000 }, async (t) => {
    let read;
    const { store, run, stop: end, stopped, closeRunner, crashRunner } = await working(t, { answer: "not_yet", reason: "x" }, {
      runnerTiming: { leaseMs: 5_000, renewEveryMs: 1_000, stopMarginMs: 1_000, pollMs: 20, commandPollMs: 600_000 },
      opening: (opened) => {
        opened.watchCommands = () => () => {};
        const commands = opened.commands.bind(opened);
        opened.commands = async (...given) => {
          const rows = await commands(...given);
          await read?.();
          return rows;
        };
      },
    });
    const stop = () => end(by === "host" ? "?by_host=true" : "");
    if (when.startsWith("as")) {
      await stop();
      await closeRunner();
    } else {
      read = () => ((read = undefined), stop());
      await crashRunner();
    }
    await stopped();
    const goal = goalOf(await runEntries(store, run));
    assert.equal(goal?.goal[0].text.startsWith(GOAL), by === "host" ? true : undefined);
  });
}

test("a run started in its host's words has no goal until a person writes; the word needs words beside it, and a member may not say it", { timeout: 150_000 }, async (t) => {
  await serverStoreOnTarget();
  const { api, start, answers, asked } = await server(t, { answer: "done", reason: "x" });
  await start("keeper");
  await until(() => asked().length === 1, "a person's run is read");
  const begin = (goal, headers) => api("POST", "/agents/keeper/runs", { input: { content: "Carry on with the list." }, goal }, headers);
  assert.equal((await begin({ by_host: true }, { "agentrun-caller": "person" })).status, 403);
  const { run_id: run } = (await begin({ by_host: true })).body;
  await until(async () => (await api("GET", `/runs/${run}`)).body.status === "completed", "it ends");
  assert.deepEqual([asked().length, (await answers(run)).length], [1, 0]);
  assert.equal((await api("PATCH", `/runs/${run}`, { max_cost_usd: 2, goal: { by_host: true } })).status, 422);
  assert.ok((await api("POST", `/runs/${run}/messages`, { content: "And the prices." })).status < 300);
  await until(async () => (await answers(run)).length === 1, "the person's turn is read");
  const goal = JSON.stringify(asked().at(-1).messages).split("THE SERVER SAYS")[0];
  assert.ok(goal.includes("And the prices.") && !goal.includes("Carry on with the list."), goal);
});
