// What opens a run paused idle whose turn went on under another runner (runner/adapter-loop.ts parkIdle): its own wake, or its
// worker's news, opens the pause after a turn that completed, once, and waits for the person after one that a person stopped.
// On Claude Code, Codex and pi, with the sessions, the model and the runners of stop-after-message-support.mjs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { WebSocket } from "ws";
import { runFolder } from "../dist/workspace/index.js";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { streamingSandbox } from "./fixtures/streaming-sandbox.mjs";
import { HELD_FOR_CLIENTS, HOLD_TURN } from "../dist/runner/journal-kinds.js";
import { dueWake, runEntries, wakeAtPause } from "./goes-on-support.mjs";
// Named so the Postgres job runs this file too (scripts/test-pg-files.mjs).
import {} from "./store-target.mjs";
import { AS_CODEX, lost, onRunners, onWrite, pause, storeOf, SUBJECTS, talking, until, wordsIn } from "./stop-after-message-support.mjs";
import { agent, scratch, wholeLines } from "./support.mjs";
import { quickClock } from "./trigger-support.mjs";

const SETS = { action: "set", reason: "Look again.", in_s: 36_000 };
const STARTS = { action: "start", agent_id: "helper", name: "a", content: "say 9" };

/** The test's model for a program that asks a gateway. "say 1" is answered with one call (`first`), "say 2" and the worker's
 *  "say 9" once `lets` says so. */
const gateway = async (t, first, lets) => {
  const ran = ({ messages, input }) => /"(tool_result|function_call_output)"/.test(JSON.stringify((messages ?? input).at(-1)));
  const tool = ({ tools = [] }) => tools.map(({ name }) => name).find((name) => name === first.name || name?.endsWith(`__${first.name}`));
  let calls = 0;
  const { url, requests, close } = await startFauxGateway({
    text: ({ body }) => `On ${wordsIn(body).at(-1)}: done.`,
    call: ({ body }) => (wordsIn(body).at(-1) === "say 1" && !ran(body) && tool(body) ? { name: tool(body), id: `call_${(calls += 1)}`, input: first.input } : undefined),
    wait: async ({ body }) => { while (lets[wordsIn(body).at(-1)] === false) await pause(20); },
  });
  t.after(() => { for (const words of ["say 2", "say 9"]) lets[words] = true; return close(); });
  const all = () => requests.filter(({ method }) => method === "POST").map(({ body }) => body);
  return { url, all, bodies: async () => all() };
};

/** The same model in the process, for pi: `lets` is told it in files. */
async function inProcess(t, first, lets) {
  const dir = await scratch(t);
  const [faux, asked] = [join(dir, "model.mjs"), join(dir, "asked.jsonl")];
  await writeFile(asked, "");
  await writeFile(faux, `import { appendFileSync, existsSync } from "node:fs";
const wordsIn = ${wordsIn};
export default async function reply({ messages }, faux) {
  appendFileSync(${JSON.stringify(asked)}, JSON.stringify({ messages }) + "\\n");
  const words = wordsIn({ messages }).at(-1);
  if (words === "say 1" && messages.at(-1)?.role !== "toolResult") return faux.message(faux.toolCall(${JSON.stringify(first.name)}, ${JSON.stringify(first.input)}), { stopReason: "toolUse" });
  while (existsSync(${JSON.stringify(dir)} + "/holds " + words)) {
    if (faux.signal?.aborted) return faux.message("", { stopReason: "aborted" });
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return faux.message("On " + words + ": done.");
}
`);
  lets.told = async () => { for (const words of ["say 2", "say 9"]) await (lets[words] ? rm(join(dir, `holds ${words}`), { force: true }) : writeFile(join(dir, `holds ${words}`), "")); };
  await lets.told();
  const all = () => wholeLines(readFileSync(asked, "utf8")).map((line) => JSON.parse(line));
  return { faux, all, bodies: async () => all() };
}

/** How long a run claimed from now on is kept at rest for its terminal. */
const idle = (ms) => { process.env.AGENTRUN_SERVE_CODEX_STANDIN = JSON.stringify({ ...JSON.parse(process.env.AGENTRUN_SERVE_CODEX_STANDIN), attachIdleMs: ms }); };

/** A run that set a wake on itself, or with `news` started a worker, in its first turn, paused idle, and then at work on "say 2". */
async function atWork(t, name, news, stays = false) {
  const subject = SUBJECTS[name];
  const lets = { "say 2": false, "say 9": false, told: async () => {} };
  const first = news ? { name: "team", input: STARTS } : { name: "wake", input: SETS };
  let data, faux, all;
  const tools = news ? { tools: ["team"], tool_settings: { team: { agents: ["helper"] } } } : { tools: ["wake"] };
  const on = onRunners(t, {
    ...subject,
    agent: { ...subject.agent, ...tools },
    // A message that says what it expects is taken by a release's runner: this checkout's says it is one.
    served: SUBJECTS.Codex.served,
    model: async (t) => { const model = await (name === "pi" ? inProcess : gateway)(t, first, lets); ({ faux, all } = model); return model; },
    ...(name === "pi" ? { options: (model) => ({ faux: model.faux, fauxDocker: true, at: (server) => void (data = server.data) }) } : {}),
    env: async (...given) => {
      const env = await subject.env(...given);
      return { ...env, AGENTRUN_RUN_WAKES: "1", AGENTRUN_RUN_TEAMS: "1", AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ command: process.execPath, ...JSON.parse(env.AGENTRUN_SERVE_CODEX_STANDIN ?? "{}"), attachGraceMs: 2_000, attachIdleMs: 1_500 }) };
    },
    started: async (server) => {
      if (news) assert.equal((await server.api("POST", "/agents", agent("helper", { ...subject.agent, tools: [] }))).status, 201);
      const made = await server.api("POST", "/agents", agent("one", { ...subject.agent, ...tools }));
      assert.equal(made.status, 201, JSON.stringify(made.body));
      const run = await server.api("POST", "/agents/one/runs", { input: { content: "" } });
      assert.equal(run.status, 202, JSON.stringify(run.body));
      return run.body.run_id;
    },
  }, name === "Codex" ? AS_CODEX : undefined, name !== "pi" ? { runnerTiming: { drainMs: 0 } } : {
    runnerTiming: { drainMs: 0 }, get faux() { return faux; }, fauxDocker: true,
    computerForClaim: async (launch) => streamingSandbox(runFolder(data, launch.agentId, launch.runId)),
  });
  const talk = await talking(t, on.subject, { runner: false, triggerClock: quickClock });
  const { runs } = talk.server.store;
  const paused = () => until(async () => { const { state, runner } = await runs.get(talk.id); return state === "parked" && runner === null; }, "the run paused and released", 90_000);
  const times = async (words) => (await talk.asked()).filter((one) => one === words).length;
  await paused();
  if (stays) idle(60_000);
  assert.equal((await talk.api("POST", "/messages", { content: "say 2" })).status, 202);
  await until(async () => (await times("say 2")) === 1, "the model asked with it", 60_000);
  return {
    talk, paused, times, asked: () => all().length,
    let: async (words) => { lets[words] = true; await lets.told(); },
    /** Its runner closes, and the next one goes on with the turn. */
    changes: async () => { const had = await times("say 2"); await on.closes(); await on.next(); await until(async () => (await times("say 2")) > had, "the turn goes on", 90_000); },
    closes: on.closes, next: on.next,
    /** A terminal that opens the paused run, its runner then lost, `first` done before: no turn. */
    comesAndIsLost: async (first = () => {}) => {
      const { epoch } = await runs.get(talk.id);
      const { url, token } = talk.server;
      const ask = () => new WebSocket(`${url.replace(/^http/, "ws")}/v2/runs/${talk.id}/attach/${subject.cli}`, { headers: { authorization: `Bearer ${token}`, "agentrun-wake": "1" } }).on("error", () => {});
      const asks = [ask()];
      const again = setInterval(() => asks.push(ask()), 2_000);
      try {
        await until(async () => { const run = await runs.get(talk.id); return run.epoch > epoch && run.runner !== null; }, "a runner has the run for its terminal", 60_000);
        await first();
      } finally {
        clearInterval(again);
        for (const one of asks) one.terminate();
      }
      const had = await lost(talk);
      await until(async () => (await runs.get(talk.id)).epoch > had + 1, "the next runner has the run", 60_000);
    },
  };
}

/** The run at rest after "say 2" with its terminal open, held on the record. `first`: given the terminal before its runner
 *  changes. Then under another runner, where the run pauses. */
async function atRest(t, name, { news = false, first = () => {}, ms = 500 } = {}) {
  const at = await atWork(t, name, news, true);
  const { talk } = at;
  const holds = async () => (await runEntries(talk.server.store, talk.id)).filter(({ kind }) => kind === HOLD_TURN);
  const before = (await holds()).length;
  const terminal = await talk.rejoined();
  await at.let("say 2");
  await talk.answered("say 2");
  await until(async () => (await holds()).length > before, "the run held for its terminal");
  await first(terminal, { ...at, holds });
  const posted = at.asked();
  await at.closes();
  idle(ms);
  await at.next();
  return { ...at, holds, posted };
}

const opens = ({ talk, paused, asked, comesAndIsLost }, opens, first) => wakeAtPause(talk.server, { run: talk.id, agentId: "one", asked, paused, opens, back: [() => comesAndIsLost(first)] });

/** What the newest hold on the record says of the run's wakes. */
const word = async ({ holds }) => (await holds()).at(-1)?.data.takesWakes;

/** Its worker ends: the paused run hears of it, once. */
async function newsOnce({ talk, paused, let: lets }) {
  assert.equal((await talk.api("GET", "")).body.takes_wakes, true);
  const [{ id: worker }] = await talk.server.store.runs.list({ labels: { started_by: talk.id } });
  const told = async () => (await talk.requested()).filter(([, body]) => body.includes(`Run ${worker} ended`)).length;
  assert.equal(await told(), 0);
  await lets("say 9");
  await until(async () => (await told()) > 0, "the lead hears of it", 90_000);
  await paused();
  await pause(3_000);
  await paused();
  assert.equal(await told(), 1);
}

for (const [name, { skip }] of Object.entries(SUBJECTS)) {
  for (const changes of [1, 2]) test(`${name}: a turn that goes on under ${changes === 1 ? "another runner" : "a third runner"} and completes leaves the run open to its own wake, which comes once`, { timeout: 300_000, skip }, async (t) => {
    const at = await atWork(t, name);
    for (let n = 0; n < changes; n++) await at.changes();
    await at.let("say 2");
    await at.talk.answered("say 2");
    await at.paused();
    await opens(at, true);
  });

  test(`${name}: a run at rest with its terminal open, and then under another runner, is open to its own wake, which comes once`, { timeout: 300_000, skip }, async (t) => {
    const at = await atRest(t, name);
    await at.paused();
    assert.equal(at.asked(), at.posted, "no request made again");
    await opens(at, true);
  });

  test(`${name}: a person's stop at a run at rest, then under another runner, leaves its wake to wait for the person's next message`, { timeout: 300_000, skip }, async (t) => {
    const at = await atRest(t, name, { first: async (terminal, { holds }) => {
      await terminal.stop();
      await until(async () => (await word({ holds })) === false, "the stop on the record");
    } });
    await at.paused();
    const { stopped_for, state } = (await at.talk.api("GET", "")).body;
    assert.deepEqual([stopped_for, state], [null, "idle"], "its page says nothing of a stop");
    await opens(at, false);
  });

  test(`${name}: a person's stop at a run at rest under another runner, which then changes too, leaves its wake to wait for the person's next message`, { timeout: 300_000, skip }, async (t) => {
    const at = await atRest(t, name, { ms: 60_000 });
    await until(async () => (await at.talk.server.store.runs.get(at.talk.id)).runner !== null, "the next runner has the run", 60_000);
    await (await at.talk.rejoined()).stop();
    await until(async () => (await word(at)) === false, "the stop on the record");
    await at.closes();
    idle(500);
    await at.next();
    await at.paused();
    await opens(at, false);
  });

  test(`${name}: a person's stop as a terminal opens the paused run, its runner then lost, leaves its wake to wait for the person's next message`, { timeout: 300_000, skip }, async (t) => {
    const at = await atRest(t, name);
    await at.paused();
    idle(60_000);
    await at.comesAndIsLost(async () => {
      await (await at.talk.rejoined()).stop();
      await until(async () => (await word(at)) === false, "the stop on the record");
      idle(500);
    });
    await at.paused();
    await opens(at, false);
  });

  test(`${name}: a paused run that an older runner holds for its terminal stays open to its own wake, which comes once`, { timeout: 300_000, skip }, async (t) => {
    const at = await atRest(t, name);
    await at.paused();
    // An older runner's hold has no word on wakes.
    const db = await storeOf(at.talk.server.data);
    await onWrite(db, "older_hold", "INSERT ON pi_entries", `NEW.run_id = '${at.talk.id}' AND NEW.record LIKE '%"${HOLD_TURN}"%'`,
      `UPDATE pi_entries SET record = REPLACE(REPLACE(record, ',"takesWakes":true', ''), ',"takesWakes":false', '') WHERE run_id = NEW.run_id AND id = NEW.id`);
    await db.close();
    idle(60_000);
    const held = (await at.holds()).length;
    await opens(at, true, async () => {
      await until(async () => (await at.holds()).length > held, "the run held for its terminal");
      assert.equal(await word(at), undefined);
      idle(500);
    });
  });

  test(`${name}: a wake that comes due while another runner holds the run for its terminal waits for the pause, and is one turn`, { timeout: 300_000, skip }, async (t) => {
    const at = await atRest(t, name, { ms: 30_000 });
    const { talk, posted } = at;
    const { runs } = talk.server.store;
    const held = async () => { const { state, runner } = await runs.get(talk.id); return state === "running" && runner !== null; };
    await until(held, "the next runner has the run", 60_000);
    const became = await dueWake(talk.server, "one", talk.id);
    await pause(3_000);
    assert.deepEqual([await held(), (await became())[0], at.asked()], [true, "due", posted], "it waits while the run is held");
    // The run pauses 30 s after its turn: the limit is well past that.
    await until(async () => (await became())[0] !== "due", "what became of the wake", 120_000);
    assert.deepEqual(await became(), ["sent", null]);
    await until(async () => at.asked() > posted, "the wake's turn", 60_000);
    await pause(3_000);
    assert.equal(at.asked(), posted + 1, "one turn");
  });

  test(`${name}: a run at rest with its terminal open, and then under another runner, is open to its worker's news, which comes once`, { timeout: 300_000, skip }, async (t) => {
    const at = await atRest(t, name, { news: true });
    await at.paused();
    await newsOnce(at);
  });

  for (const when of ["before", "after"]) test(`${name}: a turn that a person stopped ${when} another runner has its run leaves its wake to wait for the person's next message`, { timeout: 300_000, skip }, async (t) => {
    const at = await atWork(t, name);
    if (when === "after") await at.changes();
    const stopped = (await at.talk.rejoined()).stop().catch(() => {});
    if (when === "before") {
      await pause(200);
      await at.closes();
      await at.next();
    }
    await stopped;
    await at.let("say 2");
    await at.paused();
    await opens(at, false);
  });

  test(`${name}: a turn that goes on under another runner and completes leaves the run open to its worker's news, which comes once`, { timeout: 300_000, skip }, async (t) => {
    const { talk, times, ...at } = await atWork(t, name, true);
    await until(async () => (await times("say 9")) >= 1, "its worker at work", 60_000);
    await at.changes();
    await at.let("say 2");
    await talk.answered("say 2");
    await at.paused();
    await newsOnce({ talk, ...at });
  });
}

test("pi: a person's stop from its terminal after a pause, its runner then lost, leaves its wake to wait for the person's next message", { timeout: 300_000, skip: SUBJECTS.pi.skip }, async (t) => {
  const at = await atWork(t, "pi");
  const { talk } = at;
  const { runs } = talk.server.store;
  const terminal = await talk.rejoined();
  // Longer than a run at rest is kept for its terminal.
  await pause(2_500);
  // Lost as the stop is written, the turn still open.
  const { epoch: had } = await runs.get(talk.id);
  const db = await storeOf(talk.server.data);
  await onWrite(db, "lose_claim", "INSERT ON pi_entries", `NEW.run_id = '${talk.id}' AND NEW.record LIKE '%${HELD_FOR_CLIENTS}%' AND EXISTS (SELECT 1 FROM pi_submissions WHERE run_id = NEW.run_id AND status NOT IN ('done', 'unanswered'))`,
    `UPDATE runs SET runner = NULL, claimed_until = 0, epoch = epoch + 1 WHERE id = NEW.run_id AND epoch = ${had}`);
  await db.close();
  terminal.stop().catch(() => {});
  await until(async () => (await runs.get(talk.id)).epoch > had + 1, "the next runner has the run", 60_000);
  await at.let("say 2");
  await at.paused();
  await opens(at, false);
});
