// The run's host stops it by its own decision and writes to it in its own words (`by_host`: a stop, a message, a start's
// input): none of it is the person's. The goal stays what they wrote; a stop without the word is a person's,
// whenever it comes.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { goalOf } from "../dist/going-on.js";
import { goalAside } from "../dist/runner/wake-rows.js";
import { GOAL, runEntries, server } from "./goes-on-support.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { scratch } from "./support.mjs";

const MIN = 60_000, HOUR = 60 * MIN;
const T = Date.parse("2026-12-29T10:00:00Z");
let id = 0;
const row = (kind, data, model) => ({ id: ++id, kind, data, ...(model ? { model } : {}) });
const said = (text, at) => row("agentrun.message", { role: "person", text, at });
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

const until = async (check, what) => { for (let i = 0; !(await check()); i++) { assert.ok(i < 1_800, what); await new Promise((resolve) => setTimeout(resolve, 50)); } };
/** A run at work in its first turn, held there until `go` exists. */
async function working(t, options) {
  const go = join(await scratch(t), "go");
  await serverStoreOnTarget();
  const made = await server(t, options);
  const run = await made.start("keeper", { more: `\nWait for ${go}` });
  await until(() => existsSync(`${go}.waits`), "the turn is at work");
  // A read says stopped a moment before the stop's end is written: at rest means both.
  const read = async () => (await made.api("GET", `/runs/${run}`)).body;
  return { ...made, run, go, read, stopped: () => until(async () => (await made.store.runs.get(run)).endedAt !== null && (await read()).pending?.kind === "stopped", "the run stands stopped"), stop: (query = "", headers) => made.api("POST", `/runs/${run}/stop${query}`, undefined, headers), write: (body) => made.api("POST", `/runs/${run}/messages`, body) };
}

// The runner hears of no row written and polls for none: only a read of its own finds the stop, as it closes, or as its
// loop takes up a run whose runner was lost (the stop written once the claim's first delivery had read its rows).
for (const when of ["as its runner closes", "with its runner lost, before the next one's turn"]) for (const by of ["host", "person"]) {
  test(`a stop by the run's ${by} taken ${when} ${by === "host" ? "leaves the goal" : "ends the goal"}`, { timeout: 90_000 }, async (t) => {
    let read;
    const { store, run, stop: end, stopped, closeRunner, crashRunner } = await working(t, {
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
  const { api, store, start } = await server(t);
  const first = await start("keeper");
  assert.equal((await api("POST", `/runs/${first}/stop?by_host=true`, undefined, { "agentrun-caller": "person" })).status, 403);
  assert.equal((await api("POST", `/runs/${first}/stop?by_host=yes`)).status, 422);
  const begin = (goal, headers) => api("POST", "/agents/keeper/runs", { input: { content: "Carry on with the list." }, goal }, headers);
  assert.equal((await begin({ by_host: true }, { "agentrun-caller": "person" })).status, 403);
  const { run_id: run } = (await begin({ by_host: true })).body;
  const goal = async () => {
    const { stopped, host, input } = await goalAside(store, run, true), entries = await runEntries(store, run);
    const own = entries.filter(({ kind }) => kind === "pi.user" || kind === "agentrun.message").slice(0, input ? 1 : 0).map(({ id }) => id);
    return goalOf(entries, { stopped, host: new Set([...host, ...own]) })?.goal.map(({ text }) => text);
  };
  await until(async () => (await api("GET", `/runs/${run}`)).body.status === "completed", "it ends");
  assert.equal(await goal(), undefined);
  assert.equal((await api("PATCH", `/runs/${run}`, { max_cost_usd: 2, goal: { by_host: true } })).status, 422);
  assert.ok((await api("POST", `/runs/${run}/messages`, { content: "And the prices." })).status < 300);
  await until(async () => (await goal())?.length === 1, "the person's message is on the record");
  assert.deepEqual(await goal(), ["And the prices."]);
});
