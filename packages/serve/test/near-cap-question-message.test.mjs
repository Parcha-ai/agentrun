// A run told to wrap up near its cap whose turn ends with no answer is asked once for it. With its runner lost while that
// question is out, the next claim never sends the question again, and a person's message goes its own way: as the run's
// next turn, whole, once, with nothing of the question in it. The pinned Claude Code, against a stand-in gateway on
// loopback: a session that takes a message into the turn in flight, and carries what its program never read.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { RunStorage } from "../dist/store/journal/storage.js";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { agent, follow, serve, withEnv } from "./support.mjs";
import { until } from "./trigger-support.mjs";

const NAMES = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENROUTER_API_KEY"];
const skip = !existsSync("/usr/bin/setpriv") && "no setpriv here";
/** Long enough that a live runner keeps its claim, short enough that a lost one's runs out within seconds. */
const CRASHABLE = { leaseMs: 4_000, renewEveryMs: 300, stopMarginMs: 300, pollMs: 20, commandPollMs: 30 };
/** About 200,000 bytes: the first answer's tool call is refused near the cap, on what its bytes may cost. */
const LONG_TALK = "Read this line carefully, then write the file. ".repeat(4300);
const QUESTION = "this run is near its spend cap";
const PERSON = "Also say the word crane.";
const ENDS = ["completed", "failed", "cancelled", "input_required"];

/** The texts of the person's side of a request's conversation, one per block. */
const texts = (request) => request.body.messages.filter((message) => message.role === "user").flatMap((message) => (typeof message.content === "string" ? [message.content] : message.content.filter((block) => block.type === "text").map((block) => block.text)));

/** A run refused its first tool call near its cap, silent after it, and asked for its answer: that request is out when
 *  its runner is lost. With `at`, the runner is lost before that, as it has written the question that many times: 1, on
 *  the run's record alone; 2, handed to a session whose program has not read it. */
async function lostWhileAsked(t, { at: writes } = {}) {
  await serverStoreOnTarget();
  withEnv(t, { AGENTRUN_SERVE_HARNESSES: "pi,claude-agent" }, ["AGENTRUN_SERVE_HARNESSES"]);
  let lost = false;
  let died = false;
  let posts = () => [];
  const asks = (request) => texts(request).some((text) => text.includes(QUESTION));
  const gw = await startFauxGateway({
    text: () => (lost ? "Crane." : ""),
    usage: { get input() { return posts().length === 1 ? 60_000 : 50_000; }, output: 5 },
    call: () => (posts().length === 1 ? { id: "toolu_1", name: "mcp__hands__write", input: { path: "made.txt", content: "made", file_path: "made.txt" } } : undefined),
    hang: (request) => !lost && asks(request),
  });
  posts = () => gw.requests.filter((request) => request.method === "POST");
  t.after(() => gw.close());
  withEnv(t, { AGENT_MODEL_BASE_URL: gw.url, AGENT_MODEL: "claude-sonnet-5-5", AGENT_MODEL_PRICE: "1,2" }, NAMES);
  const at = await serve(t, { faux: undefined, runnerTiming: CRASHABLE });
  if (writes !== undefined) {
    const commit = RunStorage.prototype.commit;
    let seen = 0;
    t.mock.method(RunStorage.prototype, "commit", async function (batches, ...rest) {
      if (lost) return commit.call(this, batches, ...rest);
      const written = await commit.call(this, batches, ...rest);
      if (!JSON.stringify(batches).includes("agentrun:continue") || ++seen < writes) return written;
      lost = true;
      await at.crashRunner();
      died = true;
      throw new Error("the runner died");
    });
  }
  assert.equal((await at.api("POST", "/agents", agent("long", { harness: "claude-agent", tools: ["write"] }))).status, 201);
  const started = await at.api("POST", "/agents/long/runs", { input: { content: LONG_TALK }, max_cost_usd: 0.3, model_key: "not-a-secret" });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const id = started.body.run_id;
  if (writes === undefined) {
    await until(() => posts().some(asks), 90_000, "the question's request");
    lost = true;
    await at.crashRunner();
  } else await until(() => died, 90_000, "the question's write");
  const before = posts().length;
  assert.equal(posts().filter(asks).length, writes === undefined ? 1 : 0);
  const say = async () => {
    const sent = await at.api("POST", `/runs/${id}/messages`, { content: PERSON, model_key: "not-a-secret" });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
  };
  const ended = async () => {
    await follow(at.api, id, ENDS, { deadlineMs: 90_000 });
    return (await at.api("GET", `/runs/${id}`)).body;
  };
  return { ...at, id, say, ended, later: () => posts().slice(before) };
}

/** The person's message reached the model in one block of its own, with nothing of the question in that block. */
function toldOnce(requests, shown) {
  assert.ok(requests.length > 0, shown);
  for (const request of requests) {
    const said = texts(request).filter((text) => text.includes(PERSON));
    assert.equal(said.length, 1, `the message is there once: ${JSON.stringify(texts(request).map((text) => text.slice(-400)))}`);
    assert.ok(!said[0].includes(QUESTION), said[0].slice(-600));
  }
}

const rowsOf = async (at) => (await at.api("GET", `/runs/${at.id}/timeline`)).body.rows.filter((row) => row.text?.includes(QUESTION)).length;

test("claude-agent: a message sent while the runner is lost is the run's next turn: it waits at the cap as any message, is answered once raised, and the question goes out no second time", { timeout: 240_000, skip }, async (t) => {
  const at = await lostWhileAsked(t);
  await at.say();
  // The lost request keeps its hold on the cap, and the message's needs as much again, so it has no room yet.
  const waiting = await at.ended();
  assert.deepEqual([waiting.status, waiting.pending?.kind, at.later().length], ["input_required", "budget", 0], JSON.stringify(waiting));
  const raised = await at.api("PATCH", `/runs/${at.id}`, { max_cost_usd: 2 });
  assert.equal(raised.status, 200, JSON.stringify(raised.body));
  await until(() => at.later().length > 0, 60_000, "the message's request");
  await follow(at.api, at.id, ["completed", "failed", "cancelled"], { deadlineMs: 90_000 });
  const run = (await at.api("GET", `/runs/${at.id}`)).body;
  assert.deepEqual([run.status, run.result?.final_answer], ["completed", "Crane."], JSON.stringify(run));
  toldOnce(at.later(), JSON.stringify(run));
  assert.equal(await rowsOf(at), 1, "asked once");
});

for (const [writes, where] of [[1, "on the run's record alone"], [2, "handed to a session whose program never read it"]]) {
  test(`claude-agent: its runner lost with the question ${where}: the run ends with no request for it, and a later message is the person's alone`, { timeout: 240_000, skip }, async (t) => {
    const at = await lostWhileAsked(t, { at: writes });
    const first = await at.ended();
    assert.deepEqual([first.status, first.stopped_for, at.later().length], ["completed", "budget", 0], JSON.stringify(first));
    await at.say();
    await until(() => at.later().length > 0, 60_000, "the message's request");
    await until(async () => (await at.api("GET", `/runs/${at.id}`)).body.result?.final_answer === "Crane.", 60_000, "the message's answer");
    assert.equal(at.later().length, 1);
    toldOnce(at.later(), JSON.stringify(first));
    assert.equal(await rowsOf(at), 1, "asked once");
  });
}
