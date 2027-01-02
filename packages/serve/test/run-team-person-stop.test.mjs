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
import { WebSocket } from "ws";
import { teamCall } from "../dist/runner/team-rows.js";
import { openStore } from "../dist/store/index.js";
import { personStopOf } from "../dist/team-person-stop.js";
import { teamWakeId } from "../dist/team-workers.js";
import { isMessageRow } from "../dist/timeline/index.js";
import { runFolder } from "../dist/workspace/index.js";
import { codexServe, dial } from "./codex-attach-support.mjs";
import { fauxTable } from "./fixtures/faux-table.mjs";
import { streamingSandbox } from "./fixtures/streaming-sandbox.mjs";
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
    api, lead, tick, dir, clock, options,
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
          return {
            esc: async () => {
              const ack = `esc-${++asked}`;
              ws.send(JSON.stringify({ event: { type: "abort" }, ack }));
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

const ESC_HELD = "Held for its terminal: the turn was stopped";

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

/** Worker `name` mid-turn, with its terminal where `way` needs one. */
async function atWork(one, name, way) {
  const hold = one.hold(name);
  const run = await one.worker(name, hold.words);
  const terminal = way === "Esc in its terminal" ? await one.terminal(run) : undefined;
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
  await WAYS[way](one, run, terminal);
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
  await WAYS[way](one, run, terminal);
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

for (const way of Object.keys(WAYS)) {
  const skip = way === "Esc in its terminal" ? NO_TERMINAL : false;
  test(`g) ${way}: the lead's list says the worker waits, and the lead hears once that it waits for its person, a restart too`, { timeout: 300_000, skip }, async (t) => {
    const one = await teamed(t);
    const { run, terminal, hold } = await atWork(one, "a", way);
    const told = () => one.heard(`Run ${run} waits: stopped.`);
    await one.settle();
    assert.equal(await told(), 0);
    await WAYS[way](one, run, terminal);
    hold.release();
    await until(async () => (await one.tick(), (await told()) > 0), 60_000, "the lead hears it");
    assert.equal(await one.state("a"), "waits");
    await one.settle();
    assert.equal(await told(), 1);
    await one.restart();
    await one.settle(10);
    assert.equal(await told(), 1, "once, over a restart");
    assert.equal(await one.heard("a waits for its person"), 0, "and not twice over");
    // Its person writes: it works again, and ends: the lead waited, and hears the end.
    await one.say("Go on.", run);
    await until(async () => (await one.tick(), (await one.said(run, "Go on.")) > 0), 60_000, "the person's turn");
    await until(async () => (await one.tick(), (await one.state("a")) !== "waits"), 60_000, "no longer waits");
    await until(async () => (await one.tick(), (await one.heard(`Run ${run} ended: completed`)) > 0), 60_000, "the lead hears that it ended");
    assert.ok((await one.store().triggers.get(teamWakeId(one.lead))), "its team's wake");
    await terminal?.close();
  });
}
