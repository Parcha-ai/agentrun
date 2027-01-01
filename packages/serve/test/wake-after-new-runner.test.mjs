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
import { wakeAtPause } from "./goes-on-support.mjs";
// Named so the Postgres job runs this file too (scripts/test-pg-files.mjs).
import {} from "./store-target.mjs";
import { AS_CODEX, lost, onRunners, pause, SUBJECTS, talking, until, wordsIn } from "./stop-after-message-support.mjs";
import { agent, scratch } from "./support.mjs";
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
  const all = () => readFileSync(asked, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return { faux, all, bodies: async () => all() };
}

/** A run that set a wake on itself, or with `news` started a worker, in its first turn, paused idle, and then at work on "say 2". */
async function atWork(t, name, news) {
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
  assert.equal((await talk.api("POST", "/messages", { content: "say 2" })).status, 202);
  await until(async () => (await times("say 2")) === 1, "the model asked with it", 60_000);
  return {
    talk, paused, times, asked: () => all().length,
    let: async (words) => { lets[words] = true; await lets.told(); },
    /** Its runner closes, and the next one goes on with the turn. */
    changes: async () => { const had = await times("say 2"); await on.closes(); await on.next(); await until(async () => (await times("say 2")) > had, "the turn goes on", 90_000); },
    closes: on.closes, next: on.next,
    /** A terminal that opens the paused run, its runner then lost: no turn. */
    comesAndIsLost: async () => {
      const { epoch } = await runs.get(talk.id);
      const { url, token } = talk.server;
      const ask = () => new WebSocket(`${url.replace(/^http/, "ws")}/v2/runs/${talk.id}/attach/${subject.cli}`, { headers: { authorization: `Bearer ${token}`, "agentrun-wake": "1" } }).on("error", () => {});
      const asks = [ask()];
      const again = setInterval(() => asks.push(ask()), 2_000);
      try {
        await until(async () => { const run = await runs.get(talk.id); return run.epoch > epoch && run.runner !== null; }, "a runner has the run for its terminal", 60_000);
      } finally {
        clearInterval(again);
        for (const one of asks) one.terminate();
      }
      const had = await lost(talk);
      await until(async () => (await runs.get(talk.id)).epoch > had + 1, "the next runner has the run", 60_000);
    },
  };
}

const opens = ({ talk, paused, asked, comesAndIsLost }, opens) => wakeAtPause(talk.server, { run: talk.id, agentId: "one", asked, paused, opens, back: [comesAndIsLost] });

for (const [name, { skip }] of Object.entries(SUBJECTS)) {
  for (const changes of [1, 2]) test(`${name}: a turn that goes on under ${changes === 1 ? "another runner" : "a third runner"} and completes leaves the run open to its own wake, which comes once`, { timeout: 300_000, skip }, async (t) => {
    const at = await atWork(t, name);
    for (let n = 0; n < changes; n++) await at.changes();
    await at.let("say 2");
    await at.talk.answered("say 2");
    await at.paused();
    await opens(at, true);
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
    assert.equal((await talk.api("GET", "")).body.takes_wakes, true);
    const [{ id: worker }] = await talk.server.store.runs.list({ labels: { started_by: talk.id } });
    const told = async () => (await talk.requested()).filter(([, body]) => body.includes(`Run ${worker} ended`)).length;
    assert.equal(await told(), 0);
    await at.let("say 9");
    await until(async () => (await told()) > 0, "the lead hears of it", 90_000);
    await at.paused();
    await pause(3_000);
    await at.paused();
    assert.equal(await told(), 1);
  });
}
