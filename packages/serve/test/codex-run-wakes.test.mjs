// A Codex run's own wakes (AGENTRUN_RUN_WAKES) and its idle pause: which opens it, which waits, and what a stop leaves.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { test } from "node:test";
import { loseClaim } from "./store-target.mjs";
import { dueWake, hasWoken, wakeAtPause } from "./goes-on-support.mjs";
import { mintSecret } from "../dist/standard-webhooks.js";
import { hookServer, quickClock } from "./trigger-support.mjs";
import { agent, scratch, serve, withEnv } from "./support.mjs";
import { until, codexServe, talked, dial, read, pausedSoon, askedWith, answered, IDLE, IDLE_AGAINST } from "./codex-attach-support.mjs";

// A wake the run set on itself, once the run is paused idle under its open terminal.
const WAKES = { name: "wake", arguments: JSON.stringify({ action: "set", reason: "Look again.", in_s: 36_000 }) };
/** Runs whose model sets a wake when told to, and does as `then` says at any other request; `idle`: the bound they pause at. */
async function wakingServe(t, more = {}, then = () => "Codex answered.", idle = IDLE) {
  withEnv(t, { AGENTRUN_RUN_WAKES: "1" });
  const sets = (body) => JSON.stringify(body.input?.findLast((item) => item.role === "user") ?? "").includes("set a wake") && body.input.at(-1).type !== "function_call_output";
  const server = await codexServe(t, { childRuns: {}, triggerClock: quickClock, ...more }, { attachIdleMs: idle }, (body) => (sets(body) ? WAKES : then(body)), { FAKE_CODEX_MODEL: "responses" });
  assert.equal((await server.api("POST", "/agents", agent("goer", { harness: "codex", tools: ["wake"] }))).status, 201);
  return { ...server, asked: () => server.gw.seen.length };
}
const goes = async (t, server, extra = {}) => {
  const said = await talked(t, server, "set a wake", (await server.api("POST", "/agents/goer/runs", { input: { content: "" }, ...extra })).body.run_id);
  await hasWoken(server, said.id);
  return said;
};
const atPause = (server, id, opens, back) => wakeAtPause(server, { back, run: id, agentId: "goer", asked: server.asked, paused: () => pausedSoon(server, id), opens });

test("a codex run's own wake opens its idle pause on the key the run holds, also on a server started again, and after a terminal that came and went with no turn", { timeout: 300_000 }, async (t) => {
  const data = join(await scratch(t), "agents");
  const server = await wakingServe(t, { data });
  const key = `not-a-secret-${randomBytes(6).toString("hex")}`;
  const { id } = await goes(t, server, { model_key: key });
  await pausedSoon(server, id);
  await atPause(server, id, true);
  assert.ok(await dial(t, server, id, { "agentrun-wake": "1" }), "a terminal that asks");
  await pausedSoon(server, id);
  assert.equal((await read(server.api, id)).takes_wakes, true);
  await server.close();
  const second = await serve(t, { faux: undefined, childRuns: {}, triggerClock: quickClock, data });
  const became = await dueWake(second, "goer", id, "after-restart");
  const before = server.asked();
  await until(() => server.asked() > before, "the wake's turn on the second server", 90_000);
  assert.deepEqual(await became(), ["sent", null]);
  assert.deepEqual([...new Set(server.gw.seen.map(({ auth }) => auth))], [`Bearer ${key}`]);
});

// `idle`: the late stop is sent some 2.5 s after the answer, before the pause.
for (const [what, stop, idle] of [
  ["the turn was stopped from the terminal", async (tui, turn) => tui.ask("turn/interrupt", { threadId: "any", turnId: await turn("hold this") })],
  ["the turn was stopped from the terminal and its runner was lost", async (tui, turn, server, id) => {
    await tui.ask("turn/interrupt", { threadId: "any", turnId: await turn("hold this") });
    await until(async () => (await read(server.api, id)).state === "idle", "the turn over", 30_000);
    await loseClaim(server.data, id);
  }],
  ["the stop came once the turn was over", async (tui, turn) => { const turnId = await turn("one more"); await answered(tui); const told = await tui.ask("turn/interrupt", { threadId: "any", turnId }); assert.ok(!Array.isArray(told), `the stop never arrived, the socket was closed: ${JSON.stringify(told)}`); }, IDLE_AGAINST + 1_000],
]) {
  test(`a codex run paused idle after ${what}: its own wake waits for the person's next turn, and comes once after it`, { timeout: 300_000 }, async (t) => {
    const server = await wakingServe(t, {}, (body) => (JSON.stringify(body.input.findLast((item) => item.role === "user")).includes("hold this") ? new Promise((resolve) => setTimeout(resolve, 60_000, "Late.").unref()) : "Codex answered."), idle);
    const { id, tui } = await goes(t, server);
    const before = server.asked();
    tui.got.length = 0;
    await stop(tui, async (words) => {
      const { result } = await tui.ask("turn/start", { threadId: "any", clientUserMessageId: "tui-stopped", input: [{ type: "text", text: words }] });
      await until(() => server.asked() > before, "the turn's model request", 60_000);
      return result.turn.id;
    }, server, id);
    await pausedSoon(server, id);
    await atPause(server, id, false, [
      async () => assert.ok(await dial(t, server, id, { "agentrun-wake": "1" }), "a terminal that asks"),
      async () => {
        const [again, asked] = [await dial(t, server, id, { "agentrun-wake": "1" }), server.asked()];
        const { result } = await again.ask("turn/start", { threadId: "any", clientUserMessageId: "tui-again", input: [{ type: "text", text: "hold this" }] });
        await until(() => server.asked() > asked, "the turn's model request", 60_000);
        await again.ask("turn/interrupt", { threadId: "any", turnId: result.turn.id });
        return 1;
      },
    ]);
  });
}

for (const act of ["stop", "cancel"]) {
  test(`a ${act} of a codex run paused idle: its own wake opens nothing`, { timeout: 300_000 }, async (t) => {
    const server = await wakingServe(t);
    const { id } = await goes(t, server);
    await pausedSoon(server, id);
    assert.ok((await server.api("POST", `/runs/${id}/${act}`)).status < 300);
    await until(async () => (await server.store.runs.get(id)).endedAt !== null, "its end", 30_000);
    const before = server.asked();
    const became = await dueWake(server, "goer", id);
    await until(async () => (await became())[0] !== "due", "what became of the wake", 60_000);
    assert.deepEqual([(await became())[0], (await read(server.api, id)).takes_wakes, server.asked()], ["skipped", undefined, before]);
  });
}

for (const stopped of [false, true]) test(`a codex run paused idle with its worker at work and no wake of its own ${stopped ? "after a turn its terminal stopped: the worker's end waits for the person's next turn, and comes once after it" : "is opened by the worker's end, once"}`, { timeout: 300_000 }, async (t) => {
  withEnv(t, { AGENTRUN_RUN_TEAMS: "1" });
  const start = { name: "team", arguments: JSON.stringify({ action: "start", agent_id: "helper", name: "a", content: "work on it" }) };
  let ends;
  const work = new Promise((resolve) => (ends = resolve));
  t.after(() => ends("Done."));
  const server = await wakingServe(t, {}, (body) => {
    const said = JSON.stringify(body.input.findLast((item) => item.role === "user"));
    if (said.includes("work on it")) return work;
    if (said.includes("hold this")) return new Promise((resolve) => setTimeout(resolve, 60_000, "Late.").unref());
    return said.includes("start a worker") && body.input.at(-1).type !== "function_call_output" ? start : "Codex answered.";
  });
  assert.equal((await server.api("POST", "/agents", agent("helper", { harness: "codex", tools: [] }))).status, 201);
  assert.equal((await server.api("POST", "/agents", agent("leader", { harness: "codex", tools: ["team"], tool_settings: { team: { agents: ["helper"] } } }))).status, 201);
  const { id, tui } = await talked(t, server, "start a worker", (await server.api("POST", "/agents/leader/runs", { input: { content: "" } })).body.run_id);
  if (stopped) {
    const { result } = await tui.ask("turn/start", { threadId: "any", clientUserMessageId: "tui-stopped", input: [{ type: "text", text: "hold this" }] });
    await until(() => askedWith(server.gw, "hold this") > 0, "the turn's model request", 60_000);
    await tui.ask("turn/interrupt", { threadId: "any", turnId: result.turn.id });
  }
  let worker;
  await until(async () => (worker = (await server.store.runs.list({ labels: { started_by: id } }))[0]?.id), "its worker", 60_000);
  await until(() => askedWith(server.gw, "work on it") > 0, "the worker at work", 60_000);
  await pausedSoon(server, id);
  assert.equal((await read(server.api, id)).takes_wakes, stopped ? undefined : true);
  const told = () => askedWith(server.gw, `Run ${worker} ended`);
  ends("Done.");
  await until(async () => (await read(server.api, worker)).status === "completed", "the worker's end", 60_000);
  if (stopped) {
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    assert.equal(told(), 0, "it waits for the person");
    assert.equal((await server.api("POST", `/runs/${id}/messages`, { content: "And now?", expect_mode: "steer" })).status, 202);
  }
  await until(() => told() > 0, "the lead hears of it", 90_000);
  await pausedSoon(server, id);
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  assert.equal(told(), 1);
});

test("a host that delivers a paused run's wake as a steer: refused while the person's turn runs and once the run was stopped, taken as one turn at the next pause", { timeout: 300_000 }, async (t) => {
  const said = [];
  let first = async () => {}, server, id;
  const hook = await hookServer(t, async (res, sent) => {
    await first();
    const answer = await server.api("POST", `/runs/${id}/messages`, { content: sent.input.content, expect_mode: "steer", trigger_firing: { trigger_id: sent.trigger_id, firing_id: sent.firing_id } });
    said.push([answer.status, answer.body.error?.details?.reason ?? answer.body.error?.fields?.[0].reason]);
    res.writeHead(answer.status < 300 ? 202 : answer.status, { "content-type": "application/json" }).end(JSON.stringify(answer.body));
  });
  server = await wakingServe(t, { launchHook: { url: hook.url, secret: mintSecret() } }, (body) => (JSON.stringify(body.input.findLast((item) => item.role === "user")).includes("hold this") ? new Promise((resolve) => setTimeout(resolve, 4_000, "Late.")) : "Codex answered."));
  ({ id } = await goes(t, server));
  await pausedSoon(server, id);
  first = async () => {
    first = async () => {};
    assert.equal((await server.api("POST", `/runs/${id}/messages`, { content: "hold this", expect_mode: "steer" })).status, 202);
    await until(() => askedWith(server.gw, "hold this") === 1, "the person's turn", 60_000);
  };
  const became = await dueWake(server, "goer", id);
  await until(() => said.some(([status]) => status === 202), "the wake taken", 120_000).catch((error) => { throw new Error(`${error.message}: ${JSON.stringify(said)}`); });
  await until(() => askedWith(server.gw, "Look again.") === 1, "the wake's turn", 60_000);
  assert.deepEqual([await became(), said], [["sent", null], [[409, "run_working"], [202, undefined]]], JSON.stringify(said));
  await pausedSoon(server, id);
  first = async () => { assert.ok((await server.api("POST", `/runs/${id}/stop`)).status < 300); };
  const before = said.length;
  await dueWake(server, "goer", id, "after-stop");
  await until(() => said.length > before, "the delivery after the stop", 60_000);
  assert.deepEqual(said.at(-1), [422, "not_due"], "the stop put its wakes to rest");
  assert.equal(askedWith(server.gw, "Look again."), 1);
});
