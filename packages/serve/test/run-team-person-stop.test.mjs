// A worker its person stopped takes nothing from its team until that person writes: the page's Stop, a host's stop in a
// person's name, and Esc in the worker's terminal. Real runs: pi on a sandbox (the one pi takes a terminal on), the model
// the team tests' faux one. A worker that rests, broke off by itself, was paused by its host or ended by its lead is as
// it was.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { Harness } from "@earendil-works/pi-durable";
import { WebSocket } from "ws";
import { HELD_FOR_CLIENTS, KINDS } from "../dist/runner/journal-kinds.js";
import { teamCall } from "../dist/runner/team-rows.js";
import { openStore } from "../dist/store/index.js";
import { personStopOf } from "../dist/team-person-stop.js";
import { teamWakeId } from "../dist/team-workers.js";
import { isMessageRow } from "../dist/timeline/index.js";
import { runFolder } from "../dist/workspace/index.js";
import { codexServe, dial } from "./codex-attach-support.mjs";
import { fauxTable } from "./fixtures/faux-table.mjs";
import { runEntries } from "./goes-on-support.mjs";
import { streamingSandbox } from "./fixtures/streaming-sandbox.mjs";
import { dial as dialCli, modelFor, NAMES, onWrite, storeOf, SUBJECTS, talking } from "./stop-after-message-support.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { agent, follow, scratch, serve, withEnv } from "./support.mjs";
import { armed, fakeClock, until } from "./trigger-support.mjs";

const WORDS = "This worker takes no messages from its team until its person writes to it.";
const REFUSED = `team: ${WORDS}`;
const FAUX_TEAM = new URL("./fixtures/faux-team.mjs", import.meta.url).pathname;
const GOES_ON = new URL("./fixtures/faux-goes-on.mjs", import.meta.url).pathname;
const NO_TERMINAL = !existsSync("/usr/bin/setpriv") && "no setpriv here";
const calls = (list, more = "") => `Calls ${JSON.stringify(list)}${more ? `\n${more}` : ""}`;
const SANDBOX = { computer: { kind: "sandbox", provider: "docker" } };

/** A server with teams on, whose lead has run and rests, on a trigger clock the test moves. */
async function teamed(t, { agents: own = {}, options: more = {} } = {}) {
  const dir = await scratch(t);
  const sealKey = randomBytes(32);
  // A free model's run stops at 60 requests: the twenty rounds take more.
  withEnv(t, { AGENTRUN_RUN_WAKES: "1", AGENTRUN_RUN_TEAMS: "1", AGENTRUN_FREE_MODEL_REQUESTS: "1000", AGENTRUN_SEAL_KEY: sealKey.toString("base64") });
  await serverStoreOnTarget();
  const clock = fakeClock(new Date().toISOString());
  const data = join(dir, "agents");
  const options = { data, triggerClock: clock, faux: FAUX_TEAM, fauxDocker: true, computerForClaim: async (launch) => streamingSandbox(runFolder(data, launch.agentId, launch.runId)), ...more };
  let server = await serve(t, options);
  const api = (...args) => server.api(...args);
  const made = [["w1", { tools: ["wake"], ...SANDBOX }], ["asker", { tools: ["ask_person"], ...SANDBOX }], ...Object.entries(own).filter(([name]) => name !== "lead"), ["lead", { tools: ["team", "wake", "ask_person"], ...SANDBOX, ...own.lead }]];
  for (const [id, extra] of made) {
    const res = await api("POST", "/agents", agent(id, { ...extra, ...(id === "lead" ? { tool_settings: { team: { agents: [...new Set(["w1", "asker", ...Object.keys(own).filter((name) => name !== "lead")])] } } } : {}) }));
    assert.equal(res.status, 201, JSON.stringify(res.body));
  }
  const started = await api("POST", "/agents/lead/runs", { input: { content: "Hello." } });
  assert.ok(started.status < 300, JSON.stringify(started.body));
  const lead = started.body.run_id;
  await follow(api, lead, ["completed"], { deadlineMs: 60_000 });
  /** Moves the clock past what is due soon. */
  const tick = async () => {
    await sleep(300);
    const rows = await server.store.triggers.all();
    const due = [];
    for (const row of rows) {
      if (row.enabled && row.nextAt !== null) due.push(row.nextAt);
      for (const firing of await server.store.triggers.pending(row.id)) if (firing.status === "due") due.push(firing.retryAt ?? firing.nominalAt);
    }
    if (!due.some((time) => time <= clock.now() + 120_000)) return;
    const at = Math.max(clock.now(), Date.now()) + 31_000;
    await armed(clock, at, 30_000);
    clock.to(new Date(at).toISOString());
  };
  const workers = () => server.store.runs.list({ labels: { started_by: lead } });
  const one = {
    api, lead, tick, dir, clock, options, data,
    server: () => server,
    store: () => server.store,
    /** The tool, called for run `run` as its runner calls it, over `store`. */
    call: async (args, run = lead, store = server.store) => {
      const row = await store.runs.get(run);
      const answer = await teamCall({ store, env: process.env, data, sealKey }, { runId: run, agentId: row.agentId, labels: row.labels, money: { rate: 1 } }, args, randomBytes(8).toString("hex"), Math.max(clock.now(), Date.now()));
      const text = answer.output.map((part) => part.text).join("");
      return answer.isError ? text : JSON.parse(text);
    },
    worker: async (name, content = "Hello.", agentId = "w1") => {
      const said = await one.call({ action: "start", agent_id: agentId, name, content });
      assert.equal(said.name, name, JSON.stringify(said));
      return until(async () => {
        await tick();
        return (await workers()).find((row) => row.labels.worker === name)?.id;
      }, 60_000, `worker ${name}`);
    },
    /** A file a turn holds on, and the words that hold it there. */
    hold: (name) => {
      const file = join(dir, `${name}.go`);
      return { words: calls([["team", { action: "list" }]], `Hold until ${file}.`), release: () => writeFileSync(file, "") };
    },
    state: async (name) => (await one.call({ action: "list" })).workers.find((worker) => worker.name === name)?.state,
    rows: async (run) => (await api("GET", `/runs/${run}/timeline`)).body.rows,
    /** How many of run `run`'s timeline rows hold `words`. */
    said: async (run, words) => (await one.rows(run)).filter((row) => (row.text ?? row.summary ?? "").includes(words)).length,
    /** The messages of run `run`, in order, as its timeline shows them. */
    messages: async (run) => (await one.rows(run)).filter(isMessageRow).map((row) => row.text ?? row.summary),
    /** How often the lead has been told `words`, in all its messages. */
    heard: async (words) => (await one.messages(lead)).join("\n").split(words).length - 1,
    say: async (content, run, headers) => {
      const sent = await api("POST", `/runs/${run}/messages`, { content }, headers);
      assert.equal(sent.status, 202, JSON.stringify(sent.body));
    },
    /** A few rounds of the engine and the runner. */
    settle: async (rounds = 6) => {
      for (let n = 0; n < rounds; n++) await tick();
    },
    /** Every team message's firing has left the engine's hands. */
    delivered: () => until(async () => {
      await tick();
      for (const row of await server.store.triggers.all()) {
        if (row.target.kind !== "message_run" || !row.target.team) continue;
        const firings = await server.store.triggers.firings(row.id);
        if (row.enabled && row.nextAt !== null && !firings.length) return false;
        if (firings.some((firing) => firing.status === "due")) return false;
      }
      return true;
    }, 60_000, "the team's messages delivered or refused"),
    restart: async () => {
      await server.stop();
      server = await serve(t, options);
    },
    /** The store over a connection of its own, as a runner in a process of its own has it. */
    apart: async () => {
      const store = await openStore({ dataDir: data, role: "runner" });
      t.after(() => store.close());
      return store;
    },
    /** Worker run `id`'s pi terminal, once its front is handed over. */
    terminal: async (id) => {
      await until(async () => (await server.store.agentAttaches.of(id)).some((row) => row.cli === "pi"), 60_000, "its terminal's front");
      for (const end = Date.now() + 60_000; ; await sleep(50)) {
        const ws = new WebSocket(`${server.url.replace(/^http/, "ws")}/v2/runs/${id}/attach/pi`, { headers: { authorization: `Bearer ${server.token}` } });
        t.after(() => ws.terminate());
        const got = [];
        ws.on("message", (frame) => got.push(JSON.parse(String(frame))));
        const opened = await new Promise((resolve) => (ws.once("open", () => resolve(true)), ws.once("error", () => resolve(false)), ws.once("unexpected-response", () => resolve(false))));
        if (opened) {
          await until(async () => got.some((frame) => Array.isArray(frame.history)), 30_000, "its history");
          let asked = 0;
          const press = () => {
            const ack = `esc-${++asked}`;
            ws.send(JSON.stringify({ event: { type: "abort" }, ack }));
            return ack;
          };
          return {
            /** Pressed, its answer not waited for. */
            press,
            esc: async () => {
              const ack = press();
              await until(async () => got.some((frame) => frame.ack === ack), 30_000, "the Esc answered");
            },
            close: async () => {
              if (ws.readyState === WebSocket.CLOSED) return;
              ws.close();
              await once(ws, "close");
            },
          };
        }
        if (Date.now() > end) assert.fail("the route never took the terminal");
      }
    },
  };
  return one;
}

const ESC_HELD = HELD_FOR_CLIENTS;

/** The ways a person stops a turn. Each takes the worker's run, mid-turn, and resolves once the turn is over. */
const WAYS = {
  "the page's Stop": async (one, run) => {
    assert.equal((await one.api("POST", `/runs/${run}/stop`)).status, 200);
    await until(async () => (await one.store().runs.get(run)).state === "stopped", 60_000, "stopped");
  },
  "a host's stop in a person's name": async (one, run) => {
    const res = await one.api("POST", `/runs/${run}/stop?by_host=true`, undefined, { "agentrun-caller": "somebody" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    await until(async () => (await one.store().runs.get(run)).state === "stopped", 60_000, "stopped");
  },
  "Esc in its terminal": async (one, run, terminal) => {
    const before = await one.said(run, ESC_HELD);
    await terminal.esc();
    await until(async () => (await one.said(run, ESC_HELD)) > before, 60_000, "the run holds for its terminal");
  },
};

/** Presses the Esc with `press` in run `run` at work, and hands its turn to another runner as the press is written: the
 *  claim passes on with the turn still open. Resolves with the times the press lies between, once the turn is over. */
async function escHandedOn({ store, data }, run, press, { pi = true } = {}) {
  const { runs } = store;
  const { epoch } = await runs.get(run);
  const db = await storeOf(data);
  const open = pi ? " AND EXISTS (SELECT 1 FROM pi_submissions WHERE run_id = NEW.run_id AND status NOT IN ('done', 'unanswered'))" : "";
  await onWrite(db, "other_runner", "INSERT ON pi_entries", `NEW.run_id = '${run}' AND NEW.record LIKE '%${ESC_HELD}%'${open}`,
    `UPDATE runs SET runner = NULL, claimed_until = 0, epoch = epoch + 1 WHERE id = NEW.run_id AND epoch = ${epoch}`);
  await db.close();
  const before = Date.now();
  press()?.catch?.(() => {});
  await until(async () => (await runs.get(run)).epoch > epoch + 1, 60_000, "another runner has the run");
  const after = Date.now();
  await until(async () => {
    const entries = await runEntries(store, run);
    const at = entries.findLastIndex(({ data }) => data?.summary === ESC_HELD);
    return entries.slice(at + 1).some(({ kind }) => kind === KINDS.turnEnd || kind === KINDS.end);
  }, 60_000, "the stopped turn over on the record");
  return { before, after };
}

const ELSEWHERE = "Esc in its terminal, also under another runner";
const ALL_WAYS = { ...WAYS, [ELSEWHERE]: async (one, run, terminal) => void (await escHandedOn({ store: one.store(), data: one.data }, run, () => void terminal.press())) };

/** Worker `name` mid-turn, with its terminal where `way` needs one. */
async function atWork(one, name, way) {
  const hold = one.hold(name);
  const run = await one.worker(name, hold.words);
  const terminal = way.startsWith("Esc") ? await one.terminal(run) : undefined;
  await until(async () => (await one.said(run, "Hold until")) > 0, 60_000, `${name} at work`);
  await until(async () => (await one.store().runs.get(run)).state === "running", 60_000, `${name} running`);
  await sleep(1_000);
  return { run, terminal, hold };
}

/** What of run `run` a refused message must leave as it was: its commands, its timeline and its state. */
const shape = async (one, run) => ({
  commands: (await one.store().commands(run, 0)).map((row) => row.id),
  rows: (await one.rows(run)).map((row) => [row.kind, row.text ?? row.summary]),
  state: (await one.store().runs.get(run)).state,
});

/** a) and c) over `way`, with `between` run after the stop. */
async function refusedThenWritten(t, way, between = async () => {}) {
  const one = await teamed(t);
  const other = await one.worker("b");
  await follow(one.api, other, ["completed"], { deadlineMs: 60_000 });
  const { run, terminal, hold } = await atWork(one, "a", way);
  await ALL_WAYS[way](one, run, terminal);
  hold.release();
  await one.settle();
  await between(one, run);
  await one.settle();
  const before = await shape(one, run);
  assert.equal(await one.call({ action: "message", name: "a", content: "LEAD-WHILE-STOPPED" }), REFUSED, "from the lead");
  assert.equal(await one.call({ action: "message", to: "a", content: "PEER-WHILE-STOPPED" }, other), REFUSED, "from another worker");
  await one.settle();
  assert.deepEqual(await shape(one, run), before, "nothing written into its run");

  // Its person writes: that turn runs, and while it is at work the team's next message lands.
  const again = one.hold("again");
  await one.say(again.words, run);
  await until(async () => (await one.said(run, "again.go")) > 0, 60_000, "the person's turn");
  await sleep(1_000);
  assert.deepEqual(await one.call({ action: "message", name: "a", content: "LEAD-AFTER-PERSON" }), { sent: "a" });
  assert.deepEqual(await one.call({ action: "message", to: "a", content: "PEER-AFTER-PERSON" }, other), { sent: "a" });
  await one.delivered();
  again.release();
  await until(async () => (await one.tick(), (await one.said(run, "LEAD-AFTER-PERSON")) > 0 && (await one.said(run, "PEER-AFTER-PERSON")) > 0), 60_000, "both land");
  assert.equal(await one.said(run, "WHILE-STOPPED"), 0);
  await terminal?.close();
}

for (const way of Object.keys(WAYS)) {
  const skip = way === "Esc in its terminal" ? NO_TERMINAL : false;
  test(`a, c) ${way}: the lead's message and another worker's are refused and write nothing; once its person writes, both land`, { timeout: 300_000, skip }, async (t) => {
    await refusedThenWritten(t, way);
  });
  test(`f) ${way}: the same with the server closed and opened between`, { timeout: 300_000, skip }, async (t) => {
    await refusedThenWritten(t, way, (one) => one.restart());
  });
}

/** b) A lead's message and a worker's, sent while `a` is mid-turn: `taken` has them handed to its run first, else they
 *  still wait in the engine when its person stops it. */
async function waitingAtTheStop(t, way, taken) {
  const one = await teamed(t);
  const peer = one.hold("b");
  const other = await one.worker("b", peer.words);
  await until(async () => (await one.said(other, "Hold until")) > 0, 60_000, "b at work");
  const { run, terminal, hold } = await atWork(one, "a", way);
  assert.deepEqual(await one.call({ action: "message", name: "a", content: "LEAD-WAITING" }), { sent: "a" });
  assert.deepEqual(await one.call({ action: "message", to: "a", content: "PEER-WAITING" }, other), { sent: "a" });
  const steers = async () => (await one.store().commands(run, 0)).filter((row) => row.kind === "steer");
  if (taken) {
    await until(async () => (await one.tick(), (await steers()).length === 2), 60_000, "handed to its run");
    await sleep(1_500);
    assert.deepEqual((await steers()).map((row) => row.takenAt), [null, null], "not yet given to the model");
  } else assert.equal((await steers()).length, 0, "still in the engine");
  await ALL_WAYS[way](one, run, terminal);
  hold.release();
  await until(async () => (await one.tick(), (await one.heard(WORDS)) > 0), 60_000, "the lead hears its message's words");
  peer.release();
  await until(async () => (await one.tick(), (await one.said(other, WORDS)) > 0), 60_000, "the other worker hears them");
  await one.settle();
  assert.equal(await one.said(run, "WAITING"), 0, "no turn of either");
  // Its person writes: that turn runs, and what waited at the stop still opens none.
  await one.say("Go on.", run);
  await until(async () => (await one.tick(), (await one.said(run, "Go on.")) > 0), 60_000, "the person's turn");
  await one.settle();
  assert.equal(await one.said(run, "WAITING"), 0);
  assert.equal(await one.heard(WORDS), 1, "the lead, once");
  assert.equal(await one.said(other, WORDS), 1, "the other worker, once");
  await terminal?.close();
}

for (const way of ["the page's Stop", "Esc in its terminal"]) {
  const skip = way === "Esc in its terminal" ? NO_TERMINAL : false;
  for (const taken of [false, true]) {
    test(`b) ${way}: a team's message ${taken ? "taken and not yet given to the model" : "waiting"} at the stop opens no turn, and its sender hears once`, { timeout: 300_000, skip }, async (t) => {
      await waitingAtTheStop(t, way, taken);
    });
  }
}

for (const taken of [false, true]) {
  test(`b) Esc in its terminal: a team's message ${taken ? "taken and not yet given to the model" : "waiting"} at the stop opens no turn, and its sender hears once, also under another runner`, { timeout: 300_000, skip: NO_TERMINAL }, async (t) => {
    await waitingAtTheStop(t, ELSEWHERE, taken);
  });
}

test("a, c) Esc in its terminal: the lead's message and another worker's are refused and write nothing; once its person writes, both land, also under another runner", { timeout: 300_000, skip: NO_TERMINAL }, async (t) => {
  await refusedThenWritten(t, ELSEWHERE);
});

const ROUNDS = 20;
for (const way of ["the page's Stop", "Esc in its terminal"]) {
  const skip = way === "Esc in its terminal" ? NO_TERMINAL : false;
  // Half the rounds the tool writes over a connection of its own, the person through the server.
  test(`d) ${way}: the person's message and the team's at the same moment, ${ROUNDS} rounds: never a turn the team opened alone`, { timeout: 900_000, skip }, async (t) => {
    const one = await teamed(t);
    const apart = await one.apart();
    const { run, terminal, hold } = await atWork(one, "a", way);
    let landed = 0;
    let turn = hold;
    for (let round = 0; round < ROUNDS; round++) {
      await WAYS[way](one, run, terminal);
      turn.release();
      await one.settle(2);
      const person = `PERSON-${round}.`, team = `TEAM-${round}.`;
      const writes = () => one.api("POST", `/runs/${run}/messages`, { content: person });
      const asks = () => one.call({ action: "message", name: "a", content: team }, one.lead, round % 4 < 2 ? undefined : apart);
      // Which goes first changes each round, and how long the other waits, from none at all.
      const [first, second] = round % 2 === 0 ? [writes, asks] : [asks, writes];
      const gap = [0, 10, 50, 200, 500][Math.floor(round / 2) % 5];
      const answers = await Promise.all([first(), gap ? sleep(gap).then(second) : second()]);
      const [wrote, asked] = round % 2 === 0 ? answers : [answers[1], answers[0]];
      assert.equal(wrote.status, 202, JSON.stringify(wrote.body));
      await one.delivered();
      await until(async () => (await one.tick(), (await one.said(run, person)) > 0), 60_000, `the person's turn ${round}`);
      await one.settle(2);
      if (typeof asked === "string") {
        assert.equal(asked, REFUSED);
        assert.equal(await one.said(run, team), 0, `round ${round}: refused, and in its run all the same`);
      } else {
        landed++;
        assert.deepEqual(asked, { sent: "a" });
        await until(async () => (await one.tick(), (await one.said(run, team)) > 0), 60_000, `the team's message of round ${round} lands`);
        const messages = await one.messages(run);
        const at = (words) => messages.findIndex((message) => message.includes(words));
        assert.ok(at(person) >= 0 && at(person) < at(team), `round ${round}: the team's turn before the person's: ${JSON.stringify(messages.slice(-4))}`);
      }
      // The next round's turn.
      turn = one.hold(`round-${round}`);
      await one.say(turn.words, run);
      await until(async () => (await one.said(run, `round-${round}.go`)) > 0, 60_000, `round ${round}'s turn`);
      await sleep(500);
    }
    t.diagnostic(`the team's message landed in ${landed} of ${ROUNDS} rounds, and was refused in the others`);
    assert.ok(landed > 0 && landed < ROUNDS, "both orders happened");
    turn.release();
    await terminal?.close();
  });
}

// A CLI's turn is recorded by the run's loop, not by its session, and takes the team's message into the turn under way.
test("b) Esc in its terminal after a pause: the team's message that waits is refused, and the stop reads the same once the server is opened again", { timeout: 300_000, skip: NO_TERMINAL }, async (t) => {
  withEnv(t, { AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ attachIdleMs: 1_500 }) });
  const one = await teamed(t);
  const { run, terminal, hold } = await atWork(one, "a", "Esc in its terminal");
  // Longer than a run at rest is kept for its terminal.
  await sleep(2_500);
  assert.deepEqual(await one.call({ action: "message", name: "a", content: "LEAD-WAITING" }), { sent: "a" });
  await WAYS["Esc in its terminal"](one, run, terminal);
  hold.release();
  await until(async () => (await one.tick(), (await one.heard(WORDS)) > 0), 60_000, "the lead hears its message's words");
  const stop = async () => (await personStopOf(one.store(), run))?.stands;
  const stands = await stop();
  assert.equal(stands?.escaped, true, "its person's stop, on the record");
  await terminal.close();
  await one.restart();
  assert.deepEqual(await stop(), stands);
  assert.equal(await one.call({ action: "message", name: "a", content: "LEAD-AGAIN" }), REFUSED);
  await one.say("Go on.", run);
  await until(async () => (await one.tick(), (await one.said(run, "Go on.")) > 0), 60_000, "the person's turn");
  await one.settle();
  assert.equal(await stop(), undefined, "its person has written");
  assert.equal(await one.said(run, "LEAD-"), 0, "no turn of the team's");
  assert.equal(await one.said(run, ESC_HELD), 1, "one stop");
  assert.equal(await one.heard(WORDS), 1, "told once");
});

test("b, c) Codex: a team's message handed to the turn under way, then Esc in the worker's terminal: the model never has it, its sender hears once, and the next one lands after its person writes", { timeout: 300_000 }, async (t) => {
  withEnv(t, { AGENTRUN_RUN_WAKES: "1", AGENTRUN_RUN_TEAMS: "1" });
  // `lost`: Codex answers the steer and never records it, so the model never has it until it is sent again.
  await serverStoreOnTarget();
  const server = await codexServe(t, {}, {}, undefined, { FAKE_CODEX_STEER: "lost" });
  const { api, store, gw } = server;
  const made = await api("POST", "/agents", agent("lead", { harness: "codex", tools: ["team", "wake"], tool_settings: { team: { agents: ["coder"] } } }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const lead = (await api("POST", "/agents/lead/runs", { input: { content: "Hello." } })).body.run_id;
  await follow(api, lead, ["completed"], { deadlineMs: 60_000 });
  const call = async (args) => {
    const row = await store.runs.get(lead);
    const answer = await teamCall({ store, env: process.env, data: server.data, sealKey: Buffer.from(process.env.AGENTRUN_SEAL_KEY, "base64") }, { runId: lead, agentId: row.agentId, labels: row.labels, money: { rate: 1 } }, args, randomBytes(8).toString("hex"), Date.now());
    const text = answer.output.map((part) => part.text).join("");
    return answer.isError ? text : JSON.parse(text);
  };
  // The stand-in's `idle`: it says a word, then waits until it is interrupted.
  assert.equal((await call({ action: "start", agent_id: "coder", name: "a", content: "idle" })).name, "a");
  const run = await until(async () => (await store.runs.list({ labels: { started_by: lead } }))[0]?.id, 60_000, "the worker");
  await until(async () => (await store.agentAttaches.of(run)).length > 0, 60_000, "its terminal's front");
  const tui = await until(async () => {
    const dialled = await dial(t, server, run);
    return dialled?.resumed.result && dialled;
  }, 60_000, "the terminal attached");
  const thread = tui.resumed.result.thread.id;
  await until(async () => gw.seen.some(({ body }) => JSON.stringify(body).includes("Working on it.")), 60_000, "its turn under way");
  assert.deepEqual(await call({ action: "message", name: "a", content: "LEAD-WAITING" }), { sent: "a" });
  await until(async () => (await store.commands(run, 0)).some((row) => row.kind === "steer"), 60_000, "handed to its run");
  await sleep(1_500);
  assert.deepEqual((await store.commands(run, 0)).map((row) => [row.kind, row.takenAt]), [["steer", null]], "not yet given to the model");
  await tui.ask("turn/interrupt", { threadId: thread });
  const told = async () => JSON.stringify((await api("GET", `/runs/${lead}/timeline`)).body.rows).split(WORDS).length - 1;
  await until(async () => (await told()) > 0, 90_000, "the lead hears its message's words");
  assert.deepEqual((await store.commands(run, 0)).map((row) => [row.kind, row.refused]), [["steer", WORDS]]);
  assert.equal(await call({ action: "message", name: "a", content: "LEAD-WHILE-STOPPED" }), REFUSED);
  await api("POST", `/runs/${run}/messages`, { content: "Go on." });
  await until(async () => gw.seen.some(({ body }) => JSON.stringify(body).includes("Go on.")), 60_000, "the person's turn");
  assert.deepEqual(await call({ action: "message", name: "a", content: "LEAD-AFTER-PERSON" }), { sent: "a" });
  await until(async () => gw.seen.some(({ body }) => JSON.stringify(body).includes("LEAD-AFTER-PERSON")), 60_000, "it lands");
  assert.ok(!gw.seen.some(({ body }) => JSON.stringify(body).includes("LEAD-WAITING")), "the model never had the one that waited");
  await tui.close();
});

// e) Every other way a worker stands: as it was.

test("e) a worker that rests opens for its team's message", { timeout: 240_000 }, async (t) => {
  const one = await teamed(t);
  const run = await one.worker("a");
  await follow(one.api, run, ["completed"], { deadlineMs: 60_000 });
  assert.deepEqual(await one.call({ action: "message", name: "a", content: "WAKE-UP" }), { sent: "a" });
  await until(async () => (await one.tick(), (await one.said(run, "WAKE-UP")) > 0), 60_000, "it lands");
});

/** How the team message sent last to `run` came out: its firing's status and reason. */
const outcome = async (one) => {
  await one.delivered();
  const row = (await one.store().triggers.all()).filter((t) => t.target.kind === "message_run" && t.target.team).at(-1);
  const [firing] = await one.store().triggers.firings(row.id);
  return [firing.status, firing.reason ?? null];
};

test("e) a worker whose turn broke off by itself: the send and the delivery answer as before", { timeout: 240_000 }, async (t) => {
  const one = await teamed(t, { options: { harnessTable: fauxTable(GOES_ON) }, agents: { lead: { harness: "claude-agent", computer: undefined }, cli: { harness: "claude-agent", instructions: "End interrupted." } } });
  const run = await one.worker("a", "Hello.", "cli");
  await until(async () => (await one.store().runs.get(run)).state === "stopped", 60_000, "broke off");
  assert.deepEqual(await one.call({ action: "message", name: "a", content: "AFTER-BREAK" }), { sent: "a" });
  assert.deepEqual(await outcome(one), ["skipped", "The run is stopped: it goes on with a person's message, never a trigger's."]);
});

test("e) a worker its host paused waits for its answer: the team's message is held, as before", { timeout: 240_000 }, async (t) => {
  const one = await teamed(t);
  const run = await one.worker("a", calls([["ask_person", { question: "Which one?" }]]), "asker");
  await follow(one.api, run, ["input_required"], { deadlineMs: 60_000 });
  const paused = await one.api("POST", `/runs/${run}/stop?pause=question`);
  assert.equal(paused.body.stopped, true, JSON.stringify(paused.body));
  await until(async () => (await one.store().runs.get(run)).state === "stopped", 60_000, "paused");
  assert.deepEqual(await one.call({ action: "message", name: "a", content: "WHILE-PAUSED" }), { sent: "a" });
  await one.settle();
  const row = (await one.store().triggers.all()).find((t) => t.target.kind === "message_run" && t.target.team);
  const [firing] = await one.store().triggers.firings(row.id);
  assert.deepEqual([firing.status, firing.reason], ["due", "The run is waiting on a person."]);
  assert.equal(await one.said(run, "WHILE-PAUSED"), 0);
});

test("e) a worker its lead stopped is stopped in its lead's words", { timeout: 240_000 }, async (t) => {
  const one = await teamed(t);
  const { run, hold } = await atWork(one, "a", "the page's Stop");
  await one.call({ action: "stop", name: "a" });
  await until(async () => (await one.store().runs.get(run)).state === "stopped", 60_000, "stopped");
  hold.release();
  assert.equal(await one.call({ action: "message", name: "a", content: "x" }), "team: that worker was stopped: start another one for what is left.");
  assert.equal(await one.state("a"), "ended: stopped");
});

test("e) a worker its person cancelled takes no more messages, and its team is told so", { timeout: 240_000 }, async (t) => {
  const one = await teamed(t);
  const other = await one.worker("b");
  await follow(one.api, other, ["completed"], { deadlineMs: 60_000 });
  const { run, hold } = await atWork(one, "a", "the page's Stop");
  assert.equal((await one.api("POST", `/runs/${run}/cancel`)).status, 202);
  await follow(one.api, run, ["cancelled"], { deadlineMs: 60_000 });
  hold.release();
  assert.equal(await one.call({ action: "message", name: "a", content: "x" }), "team: a was cancelled by its person: it takes no more messages.", "the lead");
  assert.equal(await one.call({ action: "message", to: "a", content: "x" }, other), "team: a was cancelled by its person: it takes no more messages.", "another worker");
  assert.equal(await one.state("a"), "ended: cancelled");
});

// g) The lead's list, and what a lead that waits for the worker hears: a person's stop is told as a stopped worker's wait,
// whichever way they stopped it.

for (const way of Object.keys(ALL_WAYS)) {
  const skip = way.startsWith("Esc") ? NO_TERMINAL : false;
  const name = way === ELSEWHERE
    ? "g) Esc in its terminal: the lead's list says the worker waits, and the lead hears once that it waits for its person and not that it ended, a restart too, also under another runner"
    : `g) ${way}: the lead's list says the worker waits, and the lead hears once that it waits for its person, a restart too`;
  test(name, { timeout: 300_000, skip }, async (t) => {
    const one = await teamed(t);
    const { run, terminal, hold } = await atWork(one, "a", way);
    const told = () => one.heard(`Run ${run} waits: stopped.`);
    await one.settle();
    assert.equal(await told(), 0);
    await ALL_WAYS[way](one, run, terminal);
    hold.release();
    await until(async () => (await one.tick(), (await told()) > 0), 60_000, "the lead hears it");
    assert.equal(await one.state("a"), "waits");
    await one.settle();
    assert.equal(await told(), 1);
    await one.restart();
    await one.settle(10);
    assert.equal(await told(), 1, "once, over a restart");
    assert.equal(await one.heard("a waits for its person"), 0, "and not twice over");
    assert.equal(await one.heard(`Run ${run} ended`), 0, "nor that it ended");
    // Its person writes: it works again, and ends: the lead waited, and hears the end.
    await one.say("Go on.", run);
    await until(async () => (await one.tick(), (await one.said(run, "Go on.")) > 0), 60_000, "the person's turn");
    await until(async () => (await one.tick(), (await one.state("a")) !== "waits"), 60_000, "no longer waits");
    await until(async () => (await one.tick(), (await one.heard(`Run ${run} ended: completed`)) > 0), 60_000, "the lead hears that it ended");
    assert.ok((await one.store().triggers.get(teamWakeId(one.lead))), "its team's wake");
    await terminal?.close();
  });
}

// The Esc is read off the record, whichever runner settles its turn.

for (const [name, { skip }] of Object.entries(SUBJECTS)) {
  test(`${name}: after an Esc the person's stop stands, with the time of the press, also under another runner`, { timeout: 300_000, skip }, async (t) => {
    const talk = await talking(t, SUBJECTS[name]);
    await talk.begins("drop 2");
    await sleep(1_000);
    const { before, after } = await escHandedOn(talk.server, talk.id, () => talk.stop(), { pi: name === "pi" });
    const stopped = await personStopOf(talk.server.store, talk.id);
    assert.equal(stopped?.stands?.escaped, true, JSON.stringify(stopped));
    assert.ok(stopped.at >= before && stopped.at <= after, `pressed between ${before} and ${after}: ${stopped.at}`);
  });
}

/** Holds the runner that takes run `run` over after `epoch` at its next look for an idle run, until `joined` is called. */
function joinsLate(t, store, run, epoch) {
  let joined = false;
  const { open } = Harness;
  t.mock.method(Harness, "open", async (...args) => {
    const harness = await open.apply(Harness, args);
    const { waitForIdle } = harness;
    harness.waitForIdle = async (...asked) => {
      if ((await store.runs.get(run)).epoch > epoch + 1) for (const end = Date.now() + 30_000; !joined && Date.now() < end; ) await sleep(20);
      return waitForIdle.apply(harness, asked);
    };
    return harness;
  });
  return { joined: () => (joined = true) };
}

test("g) Esc in its terminal, which joins the run again: the run stays held for it, and the lead hears once that the worker waits for its person, also under another runner", { timeout: 300_000, skip: NO_TERMINAL }, async (t) => {
  const one = await teamed(t);
  const { run, terminal, hold } = await atWork(one, "a", ELSEWHERE);
  const { runs } = one.store();
  const { epoch } = await runs.get(run);
  // The runner that takes the run over waits for the terminal before it finds the run idle, so the run is held for it.
  const client = joinsLate(t, one.store(), run, epoch);
  const db = await storeOf(one.data);
  await onWrite(db, "other_runner", "INSERT ON pi_entries", `NEW.run_id = '${run}' AND NEW.record LIKE '%${ESC_HELD}%'`,
    `UPDATE runs SET runner = NULL, claimed_until = 0, epoch = epoch + 1 WHERE id = NEW.run_id AND epoch = ${epoch}`);
  await db.close();
  terminal.press();
  await until(async () => (await runs.get(run)).epoch > epoch + 1, 60_000, "another runner has the run");
  await terminal.close();
  const again = await one.terminal(run);
  client.joined();
  hold.release();
  const told = () => one.heard(`Run ${run} waits: stopped.`);
  await until(async () => (await one.tick(), (await told()) > 0), 60_000, "the lead hears it");
  await one.settle();
  assert.equal((await runs.get(run)).state, "running", "held for its terminal");
  assert.equal(await one.state("a"), "waits");
  assert.equal(await told(), 1);
  assert.equal(await one.heard(`Run ${run} ended`), 0, "not that it ended");
  await again.close();
});

/** What a person reads of a team message that was not given: once, whichever way. */
const onceRefused = async (one) => assert.equal(await one.heard(WORDS), 1, "the lead, once");

test("pi: a team's message sent before an Esc opens no turn once its person has written, also under another runner", { timeout: 300_000, skip: NO_TERMINAL }, async (t) => {
  const one = await teamed(t);
  const { run, terminal, hold } = await atWork(one, "a", ELSEWHERE);
  assert.deepEqual(await one.call({ action: "message", name: "a", content: "LEAD-WAITING" }), { sent: "a" });
  await ALL_WAYS[ELSEWHERE](one, run, terminal);
  hold.release();
  await one.say("Go on.", run);
  await until(async () => (await one.tick(), (await one.said(run, "Go on.")) > 0), 60_000, "the person's turn");
  await one.delivered();
  await one.settle();
  assert.equal(await one.said(run, "WAITING"), 0, "no turn of it");
  await until(async () => (await one.tick(), (await one.heard(WORDS)) > 0), 60_000, "the lead hears its message's words");
  await onceRefused(one);
  await terminal.close();
});

/** A lead and its Codex worker, mid-turn with its terminal attached (codex-attach-support.mjs). */
async function codexTeam(t, { content = "idle", steer } = {}) {
  await serverStoreOnTarget();
  withEnv(t, { AGENTRUN_RUN_WAKES: "1", AGENTRUN_RUN_TEAMS: "1" });
  const server = await codexServe(t, {}, {}, undefined, steer ? { FAKE_CODEX_STEER: steer } : {});
  const { api, store, gw, data } = server;
  const made = await api("POST", "/agents", agent("lead", { harness: "codex", tools: ["team", "wake"], tool_settings: { team: { agents: ["coder"] } } }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const lead = (await api("POST", "/agents/lead/runs", { input: { content: "Hello." } })).body.run_id;
  await follow(api, lead, ["completed"], { deadlineMs: 60_000 });
  const call = async (args) => {
    const row = await store.runs.get(lead);
    const answer = await teamCall({ store, env: process.env, data, sealKey: Buffer.from(process.env.AGENTRUN_SEAL_KEY, "base64") }, { runId: lead, agentId: row.agentId, labels: row.labels, money: { rate: 1 } }, args, randomBytes(8).toString("hex"), Date.now());
    const text = answer.output.map((part) => part.text).join("");
    return answer.isError ? text : JSON.parse(text);
  };
  assert.equal((await call({ action: "start", agent_id: "coder", name: "a", content })).name, "a");
  const run = await until(async () => (await store.runs.list({ labels: { started_by: lead } }))[0]?.id, 60_000, "the worker");
  const sent = (words) => gw.seen.some(({ body }) => JSON.stringify(body).includes(words));
  const told = async () => JSON.stringify((await api("GET", `/runs/${lead}/timeline`)).body.rows).split(WORDS).length - 1;
  const attached = async () => {
    await until(async () => (await store.agentAttaches.of(run)).length > 0, 60_000, "its terminal's front");
    const tui = await until(async () => {
      const dialled = await dial(t, server, run);
      return dialled?.resumed.result && dialled;
    }, 60_000, "the terminal attached");
    return { ...tui, thread: tui.resumed.result.thread.id };
  };
  return { server, api, store, data, run, call, sent, told, attached };
}

test("Codex: a team's message sent before an Esc opens no turn once its person has written, also under another runner", { timeout: 300_000 }, async (t) => {
  // `lost`: Codex answers the steer and never records it, so the model never has it until it is sent again.
  const { api, store, data, run, call, sent, told, attached } = await codexTeam(t, { steer: "lost" });
  const tui = await attached();
  await until(async () => sent("Working on it."), 60_000, "its turn under way");
  assert.deepEqual(await call({ action: "message", name: "a", content: "LEAD-WAITING" }), { sent: "a" });
  await until(async () => (await store.commands(run, 0)).some((row) => row.kind === "steer"), 60_000, "handed to its run");
  await sleep(1_500);
  await escHandedOn({ store, data }, run, () => void tui.ask("turn/interrupt", { threadId: tui.thread }).catch(() => {}), { pi: false });
  await api("POST", `/runs/${run}/messages`, { content: "Go on." });
  await until(async () => sent("Go on."), 60_000, "the person's turn");
  await until(async () => (await told()) > 0, 90_000, "the lead hears its message's words");
  await sleep(3_000);
  assert.equal(await told(), 1, "once");
  await follow(api, run, ["completed"], { deadlineMs: 60_000 });
  // Its session had it already: the words go with the person's message, told as stopped, and open no turn of their own.
  assert.equal((await runEntries(store, run)).filter(({ kind }) => kind === KINDS.turnStart).length, 2, "the stopped turn and the person's");
  assert.deepEqual((await store.commands(run, 0)).filter((row) => row.body.mid_turn === true).map((row) => row.refused), [WORDS]);
  await tui.close();
});

test("Claude Code: with a client on the worker's terminal, the lead's message is refused after the Esc and opens no turn; once its person writes, their turn runs and the lead's next lands once, also under another runner", { timeout: 300_000, skip: SUBJECTS["Claude Code"].skip }, async (t) => {
  const subject = SUBJECTS["Claude Code"];
  await serverStoreOnTarget();
  const model = await modelFor(t);
  withEnv(t, { AGENTRUN_RUN_WAKES: "1", AGENTRUN_RUN_TEAMS: "1", AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), ...(await subject.env(model, t)) }, [...NAMES, "AGENTRUN_RUN_WAKES", "AGENTRUN_RUN_TEAMS", "AGENTRUN_SEAL_KEY"]);
  const server = await serve(t, { faux: undefined });
  const { api, store, data } = server;
  for (const [id, more] of [["coder", {}], ["lead", { tools: ["team", "wake"], tool_settings: { team: { agents: ["coder"] } } }]]) {
    const made = await api("POST", "/agents", agent(id, { ...subject.agent, ...more }));
    assert.equal(made.status, 201, JSON.stringify(made.body));
  }
  const lead = (await api("POST", "/agents/lead/runs", { input: { content: "Hello." } })).body.run_id;
  await follow(api, lead, ["completed"], { deadlineMs: 60_000 });
  const call = async (args) => {
    const row = await store.runs.get(lead);
    const answer = await teamCall({ store, env: process.env, data, sealKey: Buffer.from(process.env.AGENTRUN_SEAL_KEY, "base64") }, { runId: lead, agentId: row.agentId, labels: row.labels, money: { rate: 1 } }, args, randomBytes(8).toString("hex"), Date.now());
    const text = answer.output.map((part) => part.text).join("");
    return answer.isError ? text : JSON.parse(text);
  };
  assert.equal((await call({ action: "start", agent_id: "coder", name: "a", content: "drop 2" })).name, "a");
  const run = await until(async () => (await store.runs.list({ labels: { started_by: lead } }))[0]?.id, 60_000, "the worker");
  const asked = (words) => model.bodies().then((bodies) => bodies.filter((body) => JSON.stringify(body).includes(words)).length);
  const terminal = async () => subject.join(await dialCli(t, server, run, subject.cli));
  const first = await terminal();
  await until(async () => (await asked("drop 2")) > 0, 60_000, "its turn at work");
  await sleep(1_000);
  const { epoch } = await store.runs.get(run);
  // The runner that takes the run over waits for the client before it finds the run idle, so the run stays open for it.
  const client = joinsLate(t, store, run, epoch);
  const db = await storeOf(data);
  await onWrite(db, "other_runner", "INSERT ON pi_entries", `NEW.run_id = '${run}' AND NEW.record LIKE '%${ESC_HELD}%'`,
    `UPDATE runs SET runner = NULL, claimed_until = 0, epoch = epoch + 1 WHERE id = NEW.run_id AND epoch = ${epoch}`);
  await db.close();
  first.stop().catch(() => {});
  await until(async () => (await store.runs.get(run)).epoch > epoch + 1, 60_000, "another runner has the run");
  const again = await terminal();
  client.joined();
  await until(async () => (await runEntries(store, run)).some(({ kind }) => kind === KINDS.turnEnd), 60_000, "the stopped turn over");
  await sleep(2_000);
  assert.equal((await store.runs.get(run)).state, "running", "held for its terminal");
  const rows = async () => (await api("GET", `/runs/${run}/timeline`)).body.rows.map((row) => row.text ?? row.summary ?? "");
  assert.equal(await call({ action: "message", name: "a", content: "say 3 LEAD-WHILE-STOPPED" }), REFUSED);
  await sleep(3_000);
  assert.deepEqual([await asked("LEAD-WHILE-STOPPED"), (await rows()).filter((text) => text.includes("LEAD-WHILE-STOPPED")).length], [0, 0], "no turn of it");
  assert.equal(await again.say("say 4"), undefined);
  await until(async () => (await rows()).includes("On say 4: done."), 60_000, "the person's turn");
  assert.deepEqual(await call({ action: "message", name: "a", content: "say 5 LEAD-AFTER-PERSON" }), { sent: "a" });
  await until(async () => (await rows()).includes("On say 5: done."), 60_000, "the lead's next message lands");
  await sleep(3_000);
  assert.equal((await rows()).filter((text) => text.includes("LEAD-AFTER-PERSON")).length, 1, "once");
});

// A turn that completed is no stopped one, and for one turn there is one stop: the record as its runner writes it.

/** Writes `entries` at the end of run `run`'s record, in the journal's own rows. The run is at rest. */
async function onRecord(data, run, ...entries) {
  const db = await storeOf(data);
  const meta = await db.get("SELECT next_id, next_seq FROM pi_metadata WHERE run_id = ?", run);
  let [id, seq] = [Number(meta.next_id), Number(meta.next_seq)];
  for (const entry of entries) {
    await db.run("INSERT INTO pi_record_ids (run_id, id, record_type) VALUES (?, ?, 'entry')", run, id);
    await db.run("INSERT INTO pi_entries (run_id, id, conversation_id, head, commit_seq, record) VALUES (?, ?, 1, NULL, ?, ?)", run, id, seq, JSON.stringify({ ...entry, id, conversationId: 1 }));
    [id, seq] = [id + 1, seq + 1];
  }
  await db.run("UPDATE pi_metadata SET next_id = ?, next_seq = ? WHERE run_id = ?", String(id), seq, run);
  await db.close();
}

const line = (escapedAt) => ({ kind: "agentrun.phase", data: { summary: ESC_HELD, at: escapedAt ?? Date.now(), ...(escapedAt === undefined ? {} : { escapedAt }) } });
const ended = (status, escapedAt) => ({ kind: KINDS.turnEnd, data: { status, stop: null, ...(escapedAt === undefined ? {} : { escapedAt }) } });

/** A pi worker at rest, with its one turn's message and finished answer as they stand on its record. */
async function piAtRest(t) {
  const one = await teamed(t);
  const run = await one.worker("a");
  await follow(one.api, run, ["completed"], { deadlineMs: 60_000 });
  const entries = await runEntries(one.store(), run);
  const asked = entries.findLast(({ kind }) => kind === KINDS.input);
  const answer = entries.findLast(({ kind, model }) => kind === "pi.assistant" && model?.[0].stopReason === "stop");
  assert.ok(asked && answer, entries.map(({ kind }) => kind).join(" "));
  return { one, run, asked, answer, stop: () => personStopOf(one.store(), run) };
}

const landsAsEver = async (one, run, words) => {
  assert.deepEqual(await one.call({ action: "message", name: "a", content: words }), { sent: "a" });
  await until(async () => (await one.tick(), (await one.said(run, words)) > 0), 60_000, "it lands");
  await until(async () => (await one.tick(), (await one.store().runs.get(run)).state !== "running"), 60_000, "at rest again");
};

test("pi: an Esc pressed as the turn completes by itself, its row after the finished answer or before it: no stop stands, and the team's message lands", { timeout: 300_000 }, async (t) => {
  const { one, run, asked, answer, stop } = await piAtRest(t);
  await onRecord(one.data, run, line(Date.now()));
  assert.equal(await stop(), undefined, "after the answer");
  await landsAsEver(one, run, "AFTER-THE-ANSWER");
  await onRecord(one.data, run, asked, line(Date.now()), answer);
  assert.equal(await stop(), undefined, "before the answer");
  await landsAsEver(one, run, "BEFORE-THE-ANSWER");
});

test("pi: asked between the row of an Esc and the finished answer, and again after it: no stop stands", { timeout: 300_000 }, async (t) => {
  const { one, run, asked, answer, stop } = await piAtRest(t);
  await onRecord(one.data, run, asked, line(Date.now()));
  assert.equal(await stop(), undefined, "between");
  await onRecord(one.data, run, answer);
  assert.equal(await stop(), undefined, "after");
});

test("pi: a finished answer alone keeps an Esc's row from counting: one that asks for a tool, or was cut, does not, also under another runner", { timeout: 300_000 }, async (t) => {
  const { one, run, asked, answer, stop } = await piAtRest(t);
  for (const reason of ["toolUse", "aborted", "error", "deferred"]) {
    const at = Date.now();
    await onRecord(one.data, run, asked, line(at), { ...answer, model: [{ ...answer.model[0], stopReason: reason }] }, ended("interrupted"));
    assert.equal((await stop())?.at, at, reason);
  }
});

test("pi: two Escs on one turn's record are one stop: the turn's end where it has the time, else the press's own row, also under another runner", { timeout: 300_000 }, async (t) => {
  const { one, run, asked, stop } = await piAtRest(t);
  const first = Date.now();
  await onRecord(one.data, run, asked, line(first), ended("interrupted", first + 5));
  assert.deepEqual(await stop(), { at: first + 5, stands: { mark: `esc ${first + 5}`, cancelled: false, escaped: true } });
  await onRecord(one.data, run, asked, line(first + 10), ended("interrupted"));
  assert.deepEqual(await stop(), { at: first + 10, stands: { mark: `esc ${first + 10}`, cancelled: false, escaped: true } });
});

test("pi: a row without the time, or a turn that ends failed, is no stop", { timeout: 300_000 }, async (t) => {
  const { one, run, asked, stop } = await piAtRest(t);
  await onRecord(one.data, run, asked, line(), ended("interrupted"));
  assert.equal(await stop(), undefined, "a row without the time");
  await onRecord(one.data, run, asked, line(Date.now()), ended("failed"));
  assert.equal(await stop(), undefined, "a failed turn");
});

/** A Codex worker at rest, with its one turn's rows as they stand on its record. */
async function codexAtRest(t) {
  const team = await codexTeam(t, { content: "Hello." });
  await follow(team.api, team.run, ["completed"], { deadlineMs: 60_000 });
  const entries = await runEntries(team.store, team.run);
  const [begun, asked, done] = [KINDS.turnStart, KINDS.input, KINDS.turnEnd].map((kind) => entries.findLast((entry) => entry.kind === kind));
  assert.ok(begun && asked && done?.data.status === "completed", entries.map(({ kind }) => kind).join(" "));
  const landsAsEver = async (words) => {
    assert.deepEqual(await team.call({ action: "message", name: "a", content: words }), { sent: "a" });
    await until(async () => team.sent(words), 60_000, "it lands");
    await follow(team.api, team.run, ["completed"], { deadlineMs: 60_000 });
  };
  return { ...team, begun, asked, done, landsAsEver, stop: () => personStopOf(team.store, team.run) };
}

test("Codex: an Esc pressed as the turn completes by itself, its row after the turn's end or before it: no stop stands, and the team's message lands", { timeout: 300_000 }, async (t) => {
  const { data, run, begun, asked, done, landsAsEver, stop } = await codexAtRest(t);
  await onRecord(data, run, line(Date.now()));
  assert.equal(await stop(), undefined, "after the end");
  await landsAsEver("AFTER-THE-END");
  await onRecord(data, run, begun, asked, line(Date.now()), done);
  assert.equal(await stop(), undefined, "before the end");
  await landsAsEver("BEFORE-THE-END");
});

test("Codex: asked between the row of an Esc and the turn's completed end, and again after it: no stop stands", { timeout: 300_000 }, async (t) => {
  const { data, run, begun, asked, done, stop } = await codexAtRest(t);
  await onRecord(data, run, begun, asked, line(Date.now()));
  assert.equal(await stop(), undefined, "between");
  await onRecord(data, run, done);
  assert.equal(await stop(), undefined, "after");
});

// A person's Esc, on the runner that has the turn.

for (const presses of [1, 2]) {
  test(`${presses === 1 ? "an Esc" : "two Escs in one turn"}, the turn settled by its own runner: one stop, told once`, { timeout: 300_000, skip: NO_TERMINAL }, async (t) => {
    const one = await teamed(t);
    const { run, terminal, hold } = await atWork(one, "a", "Esc in its terminal");
    for (let n = 0; n < presses; n++) terminal.press();
    await until(async () => (await one.said(run, ESC_HELD)) > 0, 60_000, "the run holds for its terminal");
    hold.release();
    await until(async () => (await one.tick(), (await one.heard(`Run ${run} waits: stopped.`)) > 0), 60_000, "the lead hears it");
    await one.settle();
    assert.equal(await one.heard(`Run ${run} waits: stopped.`), 1);
    const pressed = (await runEntries(one.store(), run)).filter(({ kind }) => kind === KINDS.turnEnd).map(({ data }) => data.escapedAt);
    assert.equal(pressed.length, 1, "one turn's end");
    assert.deepEqual((await personStopOf(one.store(), run)), { at: pressed[0], stands: { mark: `esc ${pressed[0]}`, cancelled: false, escaped: true } });
    await terminal.close();
  });
}

test("a stop through the API in a run held for its terminal is no Esc", { timeout: 300_000, skip: NO_TERMINAL }, async (t) => {
  const one = await teamed(t);
  const { run, terminal, hold } = await atWork(one, "a", "Esc in its terminal");
  await WAYS["the page's Stop"](one, run);
  hold.release();
  await one.settle();
  const stopped = await personStopOf(one.store(), run);
  assert.equal(stopped?.stands?.escaped, false, JSON.stringify(stopped));
  assert.deepEqual((await runEntries(one.store(), run)).filter(({ data }) => data?.escapedAt !== undefined), [], "no time of an Esc on its record");
  await terminal.close();
});
