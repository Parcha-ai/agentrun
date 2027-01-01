// A person's message to an ended run, then a Stop while the run's new computer is still starting (its start is held back
// here, as a slow vendor holds it): the message never reaches the tool (store/sqlite/run-patch.ts refuseLeftovers withdraws
// it), the run reads stopped, every computer made is released, and a new message after the stop is answered once and
// alone. pi runs on a scripted model; claude-agent on the pinned SDK against a fake Anthropic; codex on app-server's
// stand-in against a Responses gateway on loopback. The computer is the claim's (adapter-run-spec.ts, awaited while the
// spec is built, before any session is opened or any message is sent).
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fakeAnthropic } from "@parcha/agentrun-harness-claude/testing";
import { copyStandIn } from "../../run-adapters-codex/test/stand-in.mjs";
import { closeOpenSessions, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { stranger } from "./fixtures/stranger.mjs";
import { streamingSandbox } from "./fixtures/streaming-sandbox.mjs";
import { atTestEnd, dropSchema, freshSchema, onPostgres, PG_URL, serverStoreOnTarget } from "./store-target.mjs";
import { agent, linkHarnesses, serve, whenFree } from "./support.mjs";

const { openPostgresStore, openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { cliRunSpecFromLaunch } = await import("../dist/runner/cli-run-spec.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { CODEX_STANDIN_ENV } = await import("../dist/adapters.js");
const { DATA_ENV } = await import("../dist/server-fs.js");
const { runFolder } = await import("../dist/workspace/paths.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");
const { endedReason, STOPPED_WHILE_SENDING, UNANSWERED_AT_CANCEL, WITHDRAWN_BY_STOP } = await import("../dist/store/store.js");
const { Fenced } = await import("../dist/store/index.js");
const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");
const { ROOT_CONVERSATION_ID } = await import("@earendil-works/pi-durable");
const { journalRecords } = await import("../dist/runner/journal-reader.js");
const { KINDS } = await import("../dist/runner/journal-kinds.js");
const { unbegunMessages } = await import("../dist/runner/unbegun-messages.js");
after(closeOpenSessions);

const RUN = "run-1";
const until = async (done, what, ms = 60_000) => {
  for (const end = Date.now() + ms; ; await new Promise((resolve) => setTimeout(resolve, 25))) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
  }
};

async function responsesGateway(t, text) {
  const seen = [];
  let held;
  const server = createServer(async (req, res) => {
    // Another program's probe of the fresh port is no request of the run's.
    if (stranger(req, res, { own: (path, method) => method === "POST" && path === "/v1/responses" })) return;
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push(body);
    if (seen.length === held) return; // The lost runner never gets this answer.
    const events = [{ type: "response.output_text.delta", delta: text }, { type: "response.completed", response: { usage: { input_tokens: 10, output_tokens: 5 } } }];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { seen, holdNext: () => { held = seen.length + 1; }, origin: `http://127.0.0.1:${server.address().port}` };
}

/** Each tool: its model, env, what it was asked (a count and the texts), and the spec its loop runs. */
const TOOLS = {
  pi: async () => {
    const requests = [];
    const route = { model: "faux-1", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => `routecredential${"r".repeat(12)}` }, fetch: scriptedOrigin(Array.from({ length: 10 }, (_, n) => ({ say: `Answer ${n + 1}.` })), requests), price: () => 0.1, cost: { input: 0, output: 50, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 1_000 };
    return { model: { provider: "anthropic", modelId: "claude-sonnet-5.5" }, env: {}, route, requests: () => requests.length, asked: () => requests.map((one) => JSON.stringify(one.messages)), spec: adapterRunSpecFromLaunch };
  },
  "claude-agent": async (t, dir) => {
    const fake = await fakeAnthropic({ reply: () => ({ text: "Answered." }) });
    t.after(() => fake.close());
    await linkHarnesses(dir);
    return { model: { provider: "anthropic", modelId: "claude-haiku-5-5" }, env: { [DATA_ENV]: dir, ANTHROPIC_API_KEY: `not-a-secret-${"anthropic"}`, ANTHROPIC_BASE_URL: fake.url }, requests: () => fake.messages().length, asked: () => fake.messages().map((one) => one.text), spec: cliRunSpecFromLaunch };
  },
  codex: async (t, dir) => {
    const was = process.env.AGENTRUN_CODEX_STANDIN;
    process.env.AGENTRUN_CODEX_STANDIN = "1";
    t.after(() => (was === undefined ? delete process.env.AGENTRUN_CODEX_STANDIN : (process.env.AGENTRUN_CODEX_STANDIN = was)));
    const gateway = await responsesGateway(t, "Answered.");
    const standIn = join(dir, "codex-stand-in.mjs");
    await copyStandIn(standIn);
    return { model: { provider: "openai", modelId: "gpt-test" }, env: { [CODEX_STANDIN_ENV]: JSON.stringify({ command: process.execPath, args: [standIn], env: { FAKE_CODEX_MODEL: "remote" } }), AGENT_MODEL_BASE_URL: gateway.origin, AGENT_MODEL: "gpt-test", AGENT_MODEL_API_KEY: `not-a-secret-${"gateway"}`, AGENT_MODEL_PRICE: "1,2,0.5" }, holdNext: gateway.holdNext, requests: () => gateway.seen.length, asked: () => [...gateway.seen], spec: cliRunSpecFromLaunch };
  },
};

const SENT_AGAIN = "Your message was sent again after the runner restarted";

/** One tool's run through a runner: its stores and tool, the claim's computer (counted; from `hold` on, its start waits for
 *  the test, and ends only on the claim's signal or `letGo`), and `start(name)` for a runner of its own. `lose`: a hook
 *  that makes the runner's commit of an entry of kind `state.kind` (a message entry, the take of a CLI's follow-up, unless a test
 *  names another) fail once, as a lost runner leaves it.
 *  `chosen`: while `hold` is on, a message is handed over once the loop is chosen and its computer is starting. `before`:
 *  how many messages are handed over before the loop is chosen, without `chosen`. */
async function world(t, harness, { lose = false, chosen = false, before = 1 } = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "stop-before-turn-"));
  const schema = onPostgres ? await freshSchema() : undefined;
  if (schema) atTestEnd(() => dropSchema(schema));
  const open = (role) => (schema ? openPostgresStore({ url: PG_URL, schema, role }) : openSqliteStore({ dataDir: dir, role }));
  const server = await open("server");
  const store = await open("runner");
  const runners = [];
  t.after(async () => {
    for (const one of runners) await one.close().catch(() => {});
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  const tool = await TOOLS[harness](t, dir);
  await server.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer briefly.", harness, tools: ["read"] } });
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Say hello." }, title: "t", place: { mode: "runner" }, harness, model: tool.model, ...(harness === "pi" ? { max_cost_usd: 5 } : {}) } });
  await server.flush?.();
  const computers = { made: 0, released: 0, starting: 0, cut: 0 };
  const state = { hold: false, losing: false, kind: "agentrun.message", lost: 0, startingNow: false, handed: 0 };
  let letGo;
  let gate = new Promise((resolve) => (letGo = resolve));
  const wrap = (claim) => {
    const journal = store.journal(claim);
    if (!lose) return journal;
    return new Proxy(journal, { get(target, key) {
      if (key !== "commit") return typeof target[key] === "function" ? target[key].bind(target) : target[key];
      return async (batches, ...rest) => {
        if (state.losing && batches.some((batch) => batch.some((write) => write.type === "entry" && write.value.kind === state.kind))) {
          state.losing = false;
          state.lost += 1;
          // The runner is gone before its commit: nothing is stored, and its claim is let go to run out.
          throw new Fenced(claim.runId);
        }
        return target.commit(batches, ...rest);
      };
    } });
  };
  // The runner's store, its journal the one that can lose a commit.
  const runnerStore = new Proxy(store, { get(target, key) {
    if (key === "journal") return wrap;
    const value = target[key];
    return typeof value === "function" ? value.bind(target) : value;
  } });
  const deps = {
    env: tool.env, data: dir, store: runnerStore, sealKey: Buffer.alloc(32, 7), journal: wrap,
    routeOf: async () => tool.route ?? assert.fail("a CLI run takes no pi route"),
    // The start waits for the test; a Stop ends the wait through the claim's signal, as a real start's does.
    computerForClaim: async (_run, _store, options) => {
      if (state.hold) {
        if (chosen) gate = new Promise((resolve) => (letGo = resolve));
        computers.starting += 1;
        const cut = new Promise((resolve) => (options?.signal?.aborted ? resolve("cut") : options?.signal?.addEventListener("abort", () => resolve("cut"), { once: true })));
        state.startingNow = true;
        const how = await Promise.race([gate, cut]);
        state.startingNow = false;
        if (how === "cut") {
          computers.cut += 1;
          throw Object.assign(new Error("the start was cut by the Stop"), { name: "AbortError" });
        }
      }
      computers.made += 1;
      return { release: async () => void (computers.released += 1) };
    },
  };
  const start = (name, leaseMs = 30_000) => {
    // The dispatch chooses its loop after the launch read, which on a real runner takes seconds (the child's import): while `hold`
    // is on, the read waits until a message row has been handed to the dispatch, so the message is buffered (dispatch.ts
    // `early`, answered taken at once) and a Stop after it reaches the loop that is still starting.
    let handed;
    const handedOver = new Promise((resolve) => (handed = resolve));
    const dispatch = createDispatchLoop({ launchOf: async (runId) => { if (state.hold && !chosen) await handedOver; return store.runs.launch(runId); }, resolve: (given_, given) => (given_ === harness ? createAdapterLoop((claim, run) => tool.spec(given, run, deps, claim)) : undefined) });
    const running = startRunner({ store: runnerStore, name, leaseMs, renewEveryMs: Math.min(10_000, leaseMs / 6), stopMarginMs: Math.min(5_000, leaseMs / 3), createLoop: (loopDeps) => {
      const loop = dispatch(loopDeps);
      const command = loop.command.bind(loop);
      loop.command = async (row) => {
        if (row.kind === "steer" && state.hold && !chosen) {
          // Counted once the dispatch has it: the loop is chosen after the last of `before`.
          const answer = command(row);
          if (++state.handed === before) handed();
          return answer;
        }
        if (row.kind !== "steer" || !state.hold) return command(row);
        await until(() => state.startingNow, "the loop is chosen and its computer starts");
        state.handed += 1;
        return command(row);
      };
      return loop;
    } });
    runners.push(running);
    return running;
  };
  const settled = (what, after = 0) => until(async () => { const row = await server.runs.get(RUN); return ["ended", "failed", "stopped"].includes(row.state) && row.runner === null && (row.endedAt ?? 0) > after && row; }, what);
  const rowOf = async (id) => (await server.commands(RUN, 0)).find((one) => one.id === id);
  const idle = async () => {
    for (const one of runners.splice(0)) await one.close().catch(() => {});
  };
  return { server, store, tool, computers, state, letGo: () => letGo(), start, settled, rowOf, idle };
}

/** A new message after the stop opens the run, and is answered once, alone. */
async function answeredOnce(w, previous, requests, withdrawn = true) {
  w.state.hold = false;
  await w.server.runs.reopen(RUN, { kind: "steer", body: { text: "This one.", message_id: "m2" } });
  await w.server.flush?.();
  w.start("runner-last");
  const second = await w.settled("the new message's end", previous.endedAt ?? 0);
  assert.equal(second.state, "ended", JSON.stringify(second));
  assert.equal(w.tool.requests(), requests + 1, "the new message was answered once");
  if (withdrawn) assert.ok(!w.tool.asked().slice(requests).join("\n").includes("Not this one."), "the stopped message was never sent to the model");
  await until(() => w.computers.released >= w.computers.made, "the last computer is released");
  assert.equal(w.computers.released, w.computers.made, JSON.stringify(w.computers));
}

for (const harness of Object.keys(TOOLS)) {
  // Test 1: a claim from "queued" with the message and the Stop already stored: the runner ends it on the Stop's row alone
  // (runner.ts endRetried: no loop, no computer, no tool) and the store's end decides what becomes of the message.
  test(`${harness}: a message and the Stop written before the run's first claim: the Stop ends the run alone, the message is withdrawn and never sent, and a new message is answered once and alone`, { timeout: 240_000 }, async (t) => {
    const w = await world(t, harness);
    const message = await w.server.command(RUN, { kind: "steer", body: { text: "Not this one.", message_id: "m1" } });
    await sendCommand(w.server, RUN, { kind: "stop" });
    await w.server.flush?.();
    w.start("runner-a");
    const stopped = await w.settled("the stopped run settles");
    assert.deepEqual([stopped.state, stopped.outcome], ["stopped", "stopped"], JSON.stringify(stopped));
    assert.equal((await w.rowOf(message.id)).refused, WITHDRAWN_BY_STOP, "the message is withdrawn");
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    const later = await w.server.runs.get(RUN);
    assert.deepEqual([later.state, later.outcome, later.runner, later.epoch], [stopped.state, stopped.outcome, null, stopped.epoch], "no second claim: the run is as it was");
    assert.equal(w.tool.requests(), 0, "no model request at all");
    assert.equal(w.computers.made, w.computers.released, JSON.stringify(w.computers));
    await answeredOnce(w, stopped, 0);
  });

  // Test 4, the field path (runs claimed from "running"): the claim's loop is still being chosen when the message row comes, so
  // the dispatch buffers it (dispatch.ts early, taken at once) and a Stop that comes while the computer starts reaches the
  // starting loop. Its start is cut by the Stop's signal (adapter-loop.ts, specOf throws, the catch ends the run on the Stop's
  // row alone), the message still untaken at that end. The start is never let go: only the abort ends it.
  test(`${harness}: a Stop while the new computer starts, the message buffered ahead of it: the start is cut, the message is withdrawn and never sent, the run stays stopped, and a new message is answered once and alone`, { timeout: 240_000 }, async (t) => {
    const w = await world(t, harness);
    const runnerA = w.start("runner-a");
    const first = await w.settled("the first turn's end");
    const asked = w.tool.requests();
    await runnerA.close();
    w.state.hold = true;
    const message = await w.server.runs.reopen(RUN, { kind: "steer", body: { text: "Not this one.", message_id: "m1" } });
    await w.server.flush?.();
    w.start("runner-b");
    await until(() => w.computers.starting === 1, "the new computer's start is held");
    await sendCommand(w.server, RUN, { kind: "stop" });
    await w.server.flush?.();
    const stopped = await w.settled("the stopped run settles", first.endedAt ?? 0);
    assert.equal(w.computers.cut, 1, "the Stop's signal cut the start: the path was hit");
    assert.deepEqual([stopped.state, stopped.outcome], ["stopped", "stopped"], JSON.stringify(stopped));
    assert.equal((await w.rowOf(message.id)).refused, WITHDRAWN_BY_STOP, "the message is withdrawn");
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    const later = await w.server.runs.get(RUN);
    assert.deepEqual([later.state, later.outcome, later.runner, later.epoch], [stopped.state, stopped.outcome, null, stopped.epoch], "no second claim");
    assert.equal(w.tool.requests(), asked, "no model request for it");
    assert.equal(w.computers.released, w.computers.made, JSON.stringify(w.computers));
    await answeredOnce(w, stopped, asked);
  });

  // The Stop is already there when the runner claims: the loop reads the message and the Stop in either order. Never a run
  // after the Stop.
  test(`${harness}: a message and a Stop already together at a claim from running (the Stop buffered with the message): the start is cut, the message is withdrawn and never sent`, { timeout: 240_000 }, async (t) => {
    const w = await world(t, harness);
    const runnerA = w.start("runner-a");
    const first = await w.settled("the first turn's end");
    const asked = w.tool.requests();
    await runnerA.close();
    w.state.hold = true;
    const message = await w.server.runs.reopen(RUN, { kind: "steer", body: { text: "Not this one.", message_id: "m1" } });
    await sendCommand(w.server, RUN, { kind: "stop" });
    await w.server.flush?.();
    w.start("runner-b");
    const stopped = await w.settled("the stopped run settles", first.endedAt ?? 0);
    assert.deepEqual([stopped.state, stopped.outcome], ["stopped", "stopped"], JSON.stringify(stopped));
    assert.equal(w.computers.cut, 1, "the buffered Stop cut the start");
    assert.equal((await w.rowOf(message.id)).refused, WITHDRAWN_BY_STOP);
    assert.equal(w.tool.requests(), asked, "no model request for it");
    await until(() => w.computers.released >= w.computers.made, "every computer is released");
    await answeredOnce(w, stopped, asked);
  });
}

// The messages come once the loop is chosen and its computer is starting: the loop answers a message only once its session is
// open, so the dispatch holds them (dispatch.ts, Loop.opened) and a Stop or a cancel behind them still cuts the start.
for (const harness of Object.keys(TOOLS)) for (const kind of ["stop", "cancel"]) for (const texts of [["Not this one."], ["Not this one.", "Nor this one."]]) {
  test(`${harness}: ${texts.length === 1 ? "a message" : "two messages"} for a loop whose computer is starting, then a ${kind}: the start is cut, nothing is sent, the run does not open again`, { timeout: 240_000 }, async (t) => {
    const w = await world(t, harness, { chosen: true });
    const runnerA = w.start("runner-a");
    const first = await w.settled("the first turn's end");
    const asked = w.tool.requests();
    await runnerA.close();
    w.state.hold = true;
    const ids = [(await w.server.runs.reopen(RUN, { kind: "steer", body: { text: texts[0], message_id: "m1" } })).id];
    await w.server.flush?.();
    w.start("runner-b");
    await until(() => w.state.handed === 1, "the message is handed over as the computer starts");
    for (const text of texts.slice(1)) ids.push((await w.server.command(RUN, { kind: "steer", body: { text, message_id: `m1-${ids.length}` } })).id);
    await sendCommand(w.server, RUN, { kind });
    await w.server.flush?.();
    // The start is never let go: only the Stop's signal ends it.
    const stopped = await w.settled("the stopped run settles", first.endedAt ?? 0);
    assert.equal(w.computers.cut, 1, "the start was cut");
    assert.deepEqual([stopped.state, stopped.outcome], ["stopped", kind === "stop" ? "stopped" : "cancelled"], JSON.stringify(stopped));
    for (const id of ids) assert.equal((await w.rowOf(id)).refused, kind === "stop" ? WITHDRAWN_BY_STOP : UNANSWERED_AT_CANCEL, "each message says why it did not run");
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    const later = await w.server.runs.get(RUN);
    assert.deepEqual([later.state, later.outcome, later.runner, later.epoch], [stopped.state, stopped.outcome, null, stopped.epoch], "no second claim");
    assert.equal(w.tool.requests(), asked, "no model request");
    assert.deepEqual([w.computers.starting, w.computers.released], [1, w.computers.made], "no further computer, none left");
    if (kind === "stop") await answeredOnce(w, stopped, asked);
  });
}

// Three messages sent one after another to an ended run: two are handed over before the loop is chosen, the third while its
// computer starts. The third waits behind the two the dispatch still holds, so the tool has them in the order they were sent.
for (const harness of Object.keys(TOOLS)) {
  test(`${harness}: three quick messages, the last one sent while the computer starts, reach the tool once each and in the order they were sent`, { timeout: 240_000 }, async (t) => {
    const w = await world(t, harness, { before: 2 });
    const runnerA = w.start("runner-a");
    const first = await w.settled("the first turn's end");
    await runnerA.close();
    w.state.hold = true;
    const texts = ["Quick one.", "Quick two.", "Quick three."];
    await w.server.runs.reopen(RUN, { kind: "steer", body: { text: texts[0], message_id: "q1" } });
    await w.server.command(RUN, { kind: "steer", body: { text: texts[1], message_id: "q2" } });
    await w.server.flush?.();
    w.start("runner-b");
    await until(() => w.computers.starting === 1, "the loop is chosen and its computer starts");
    assert.equal(w.state.handed, 2, "two messages came before the loop was chosen");
    await w.server.command(RUN, { kind: "steer", body: { text: texts[2], message_id: "q3" } });
    await w.server.flush?.();
    await until(() => w.state.handed === 3, "the third message is handed over while the computer starts");
    w.letGo();
    const end = await w.settled("the three messages' end", first.endedAt ?? 0);
    assert.equal(end.state, "ended", JSON.stringify(end));
    const shown = (await runTimeline(w.server, RUN, ctx)).filter((one) => one.kind === "user_message").map((one) => one.text ?? one.summary).filter((text) => texts.includes(text));
    assert.deepEqual(shown, texts, "the run's timeline: once each, in order");
    // Codex's stand-in answers a message steered into its turn with no request of its own, so its last one is on the timeline alone.
    const inRequests = harness === "codex" ? texts.slice(0, 2) : texts;
    const firstAsked = inRequests.map((text) => w.tool.asked().findIndex((one) => one.includes(text)));
    assert.ok(firstAsked.every((at, n) => at >= (firstAsked[n - 1] ?? 0)), `the model saw them in order: ${firstAsked}`);
  });
}

// A Stop that lands as the computer comes up: the message is withdrawn, or it began and the Stop cut its turn. Never both, never
// neither: a withdrawn text is in no request, one that began is in one at most, and the run does not open again by itself.
for (const harness of Object.keys(TOOLS)) {
  test(`${harness}: a Stop around the moment the computer comes up: each message is withdrawn or ran, never both, never neither`, { timeout: 240_000 }, async (t) => {
    const w = await world(t, harness, { chosen: true });
    w.start("runner-a");
    let before = await w.settled("the first turn's end");
    const texts = [];
    for (const [round, after] of [-20, 0, 5, 20, 60, 150].entries()) {
      Object.assign(w.state, { hold: true, handed: 0 });
      const starting = w.computers.starting;
      const text = `Round ${round} text.`;
      const { id } = await w.server.runs.reopen(RUN, { kind: "steer", body: { text, message_id: `round-${round}` } });
      await w.server.flush?.();
      await until(() => w.computers.starting > starting && w.state.handed === 1, "the message is handed over as the computer starts");
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const up = async () => (await wait(Math.max(0, -after)), w.letGo());
      const stop = async () => (await wait(Math.max(0, after)), sendCommand(w.server, RUN, { kind: "stop" }).catch((error) => { if (error?.name !== "RunFinal") throw error; }));
      await Promise.all([up(), stop()]);
      const settled = await w.settled(`round ${round} settles`, before.endedAt ?? 0);
      await wait(500);
      const later = await w.server.runs.get(RUN);
      assert.deepEqual([later.state, later.epoch, later.runner], [settled.state, settled.epoch, null], `round ${round}: the run does not open again by itself`);
      const row = await w.rowOf(id);
      assert.ok(row.takenAt !== null, `round ${round}: the message is settled`);
      const own = w.tool.asked().filter((one) => one.includes(text)).length;
      texts.push([after, row.refused === null ? "ran" : row.refused === WITHDRAWN_BY_STOP ? "withdrawn" : row.refused === STOPPED_WHILE_SENDING ? "being sent" : row.refused, own]);
      assert.ok([null, WITHDRAWN_BY_STOP, STOPPED_WHILE_SENDING].includes(row.refused), `round ${round}: ${row.refused}`);
      if (row.refused === WITHDRAWN_BY_STOP) assert.equal(own, 0, `round ${round}: a withdrawn message is in no request`);
      else assert.ok(own <= 1, `round ${round}: a message that began is asked once at most`);
      const shown = (await runTimeline(w.server, RUN, ctx)).filter((one) => one.kind === "user_message" && (one.text ?? one.summary) === text).length;
      if (row.refused !== STOPPED_WHILE_SENDING) assert.equal(shown, row.refused === null ? 1 : 0, `round ${round}: on the run's timeline once when it began, never when it was withdrawn`);
      before = settled;
    }
    t.diagnostic(JSON.stringify(texts));
    await until(() => w.computers.released >= w.computers.made, "every computer is released");
    w.state.hold = false;
    const asked = w.tool.requests();
    await w.server.runs.reopen(RUN, { kind: "steer", body: { text: "The last one.", message_id: "last" } });
    await w.server.flush?.();
    assert.equal((await w.settled("the last message's end", before.endedAt ?? 0)).state, "ended");
    const last = w.tool.asked().slice(asked).join("\n");
    for (const [round, [, how]] of texts.entries()) if (how === "withdrawn") assert.ok(!last.includes(`Round ${round} text.`), `round ${round}'s withdrawn text is not in the next request`);
  });
}

// A CLI's follow-up on a reopened run is marked before it is sent and taken after (the record's message entry). A runner lost
// between the two leaves the mark and the row untaken.
test("a run paused at its cap, two raises and then a Stop while its computer starts: no raise is applied, nothing is sent, and the next message runs under the cap the run shows", { timeout: 120_000 }, async (t) => {
  await serverStoreOnTarget();
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "stop-before-raise-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // The priced faux model, each request it is asked noted in a file.
  const asked = join(dir, "asked");
  const faux = join(dir, "faux.mjs");
  writeFileSync(asked, "");
  writeFileSync(faux, `import { appendFileSync } from "node:fs";
import reply from ${JSON.stringify(new URL("./fixtures/faux-output-priced.mjs", import.meta.url).href)};
export { cost } from ${JSON.stringify(new URL("./fixtures/faux-output-priced.mjs", import.meta.url).href)};
export default (context, faux) => (appendFileSync(${JSON.stringify(asked)}, "x"), reply(context, faux));
`);
  const requests = () => readFileSync(asked, "utf8").length;
  let hold = false;
  let starting = 0;
  let letGo;
  const gate = new Promise((resolve) => (letGo = resolve));
  t.after(() => letGo());
  let data;
  const server = await serve(t, { faux, fauxDocker: true, computerForClaim: async (launch, _store, options) => {
    if (hold) {
      starting += 1;
      await Promise.race([gate, new Promise((_, reject) => options.signal.addEventListener("abort", () => reject(Object.assign(new Error("the start was cut by the Stop"), { name: "AbortError" })), { once: true }))]);
    }
    return streamingSandbox(runFolder(data, launch.agentId, launch.runId));
  } });
  data = server.data;
  const { api, store } = server;
  assert.equal((await api("POST", "/agents", agent("box", { computer: { kind: "sandbox", provider: "docker" } }))).status, 201);
  // Its first request alone may cost more than the cap: the run pauses before it is sent.
  const id = (await whenFree(() => api("POST", "/agents/box/runs", { input: { content: "Say hello." }, max_cost_usd: 0.05 }))).body.run_id;
  const view = async () => (await api("GET", `/runs/${id}`)).body;
  const rests = (state) => until(async () => { const row = await store.runs.get(id); return row.state === state && row.runner === null; }, `the run is ${state}, held by no runner`);
  await rests("parked");
  assert.equal((await view()).pending?.kind, "budget");
  hold = true;
  assert.equal((await api("PATCH", `/runs/${id}`, { max_cost_usd: 1 })).status, 200);
  await until(() => starting === 1, "the first raise opens the run and its computer starts");
  assert.equal((await api("PATCH", `/runs/${id}`, { max_cost_usd: 5 })).status, 200);
  // Time for the runner's poll to hand the second raise on; the Stop is written behind both.
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal((await api("POST", `/runs/${id}/stop`, {})).status, 200);
  await rests("stopped");
  hold = false;
  const raises = (await store.commands(id, 0)).filter((row) => row.kind === "raise");
  assert.deepEqual(raises.map((row) => row.refused), [endedReason("stopped"), endedReason("stopped")]);
  assert.equal(starting, 1, "no further computer starts");
  assert.equal(requests(), 0);
  assert.equal((await view()).cost.cap_usd, 0.05);
  assert.equal((await api("POST", `/runs/${id}/messages`, { content: "Say hello." })).status, 202);
  await rests("parked");
  const after = await view();
  assert.deepEqual([after.pending?.kind, after.cost.cap_usd, requests()], ["budget", 0.05, 0], "the next message is held to the cap the run shows");
});

// A prompt's receipt is in the saved rollout only once the journal batch containing it has committed.
function receipts(records) {
  const found = [];
  for (const { kind, data } of records) {
    if (kind !== "kernel.start" || data.name !== "journal") continue;
    for (const [name, stream] of Object.entries(data.input.streams)) {
      if (!name.startsWith("rollout:")) continue;
      for (const entry of stream.entries) {
        const item = entry.data && JSON.parse(entry.data).payload?.item;
        if (item?.type === "UserMessage") found.push({ step: data.stepId, id: item.client_id });
      }
    }
  }
  return found;
}

function savedPrompt(records) {
  const prompts = records.filter((one) => one.kind === "kernel.submission" && one.data.kind === "prompt");
  const id = prompts[1]?.data.id;
  if (!id) return;
  const saved = new Set(records.filter((one) => one.kind === "kernel.end" && one.data.status === "completed").map((one) => one.data.stepId));
  return {
    placed: records.some((one) => one.kind === "kernel.start" && one.data.placed.includes(id)),
    receipt: receipts(records).some((one) => one.id === id && saved.has(one.step)),
  };
}

// Keep the sender from taking its row until the gateway has the request. For a lost receipt, hold the
// session writer just before its rollout append. Read what survived when the next runner opens the session.
function loseCodexSend(w, placed, receipt) {
  const spec = w.tool.spec;
  if (placed) w.tool.holdNext();
  w.tool.spec = async (...args) => {
    const run = await spec(...args);
    const open = run.adapter.open.bind(run.adapter);
    run.adapter.open = async (sessionSpec, io) => {
      const writer = io.writer;
      if (w.state.lost) w.state.saved = savedPrompt(await writer.read());
      if (!receipt && w.state.losing) {
        const append = writer.append.bind(writer);
        writer.append = async (records) => {
          const hold = placed ? receipts(records).length > 0 : records.some((one) => one.kind === "kernel.start" && one.data.placed.length);
          if (!hold) return append(records);
          await until(() => w.state.lost, "the runner is lost before the session write");
          throw new Fenced(RUN);
        };
      }
      const session = await open(sessionSpec, io);
      if (w.state.lost) {
        const recover = session.recover.bind(session);
        session.recover = async () => {
          const rows = await runTimeline(w.server, RUN, ctx);
          w.state.noticesBeforeRecovery = rows.filter((one) => one.summary?.includes(SENT_AGAIN)).length;
          await recover();
        };
      }
      if (placed && w.state.losing) {
        const send = session.send.bind(session);
        session.send = async (...args) => {
          const before = w.tool.requests();
          await send(...args);
          await until(() => w.tool.requests() > before, "the follow-up reaches the model");
          if (receipt) await until(async () => savedPrompt(await writer.read())?.receipt, "the follow-up receipt is saved");
        };
      }
      return session;
    };
    return run;
  };
}

for (const [harness, title, placed, receipt] of [
  ["claude-agent", "a runner lost after the send was marked and before its row was taken: the next claim sends the message again, once, and says so"],
  ["codex", "a saved but unplaced message reaches the model for the first time after takeover, without a resend notice", false, false],
  ["codex", "a placed message with a saved receipt is not sent again after takeover and has no resend notice", true, true],
  ["codex", "a placed message without a saved receipt is sent again after takeover with one resend notice", true, false],
]) {
  test(`${harness}: ${title}`, { timeout: 240_000 }, async (t) => {
    const w = await world(t, harness, { lose: true });
    const runnerA = w.start("runner-a");
    const first = await w.settled("the first turn's end");
    const asked = w.tool.requests();
    await runnerA.close();
    if (harness === "codex") loseCodexSend(w, placed, receipt);
    w.state.losing = true;
    const message = await w.server.runs.reopen(RUN, { kind: "steer", body: { text: "Say it again.", message_id: "m1" } });
    await w.server.flush?.();
    w.start("runner-b", 2_000);
    await until(() => w.state.lost === 1, "the take is lost with the runner");
    const before = w.tool.requests();
    w.start("runner-c", 2_000);
    const second = await w.settled("the message's end", first.endedAt ?? 0);
    assert.equal(second.state, "ended", JSON.stringify(second));
    const row = await w.rowOf(message.id);
    assert.ok(row.takenAt !== null && row.refused === null, JSON.stringify(row));
    const said = (await runTimeline(w.server, RUN, ctx)).map((one) => `${one.kind}:${one.text ?? one.summary ?? ""}`);
    assert.equal(said.filter((line) => line === "user_message:Say it again.").length, 1, "its words once on the timeline");
    assert.ok(w.tool.requests() > asked, "the message was answered");
    if (harness === "codex") {
      assert.deepEqual(w.state.saved, { placed, receipt });
      const counts = w.tool.asked().map((body) => body.split("Say it again.").length - 1);
      assert.deepEqual(counts.slice(asked, before), placed ? [1] : [], "occurrences per request before takeover");
      assert.deepEqual(counts.slice(before), receipt ? [0] : [1], "occurrences per request after takeover");
      const notices = placed && !receipt ? 1 : 0;
      assert.equal(said.filter((line) => line.includes(SENT_AGAIN)).length, notices, "resend notices");
      assert.equal(w.state.noticesBeforeRecovery, notices, "the notice is on the timeline before recovery sends");
    } else {
      assert.ok(said.some((line) => line.includes(SENT_AGAIN)), `the run says it was sent again: ${JSON.stringify(said)}`);
    }
  });
}

test("codex: a message stopped while the resend notice is being flushed stays stopped and a later message is answered once", { timeout: 120_000 }, async (t) => {
  const w = await world(t, "codex", { lose: true });
  const runnerA = w.start("runner-a");
  const first = await w.settled("the first turn's end");
  await runnerA.close();
  loseCodexSend(w, true, false);
  w.state.losing = true;
  const waiting = unbegunMessages();
  await waiting.took("m1", () => w.server.runs.reopen(RUN, { kind: "steer", body: { text: "Say it again.", message_id: "m1" } }));
  await w.server.flush();
  w.start("runner-b", 2_000);
  await until(() => w.state.lost === 1, "the take is lost with the runner");
  const before = w.tool.requests();
  assert.equal(w.tool.asked().at(-1).split("Say it again.").length - 1, 1);

  // The attached client's stop reaches both the live loop and the waiting command row.
  const spec = w.tool.spec;
  w.tool.spec = async (...args) => {
    const run = await spec(...args);
    Object.assign(run.attached, { stopped: waiting.stopped, begun: waiting.begun });
    return run;
  };
  const flush = w.store.flush.bind(w.store);
  const release = Promise.withResolvers();
  let held;
  t.mock.method(w.store, "flush", async (claim) => {
    if (claim && !held && (await runTimeline(w.server, RUN, ctx)).some((one) => one.summary?.includes(SENT_AGAIN))) {
      held = claim;
      await release.promise;
    }
    return flush(claim);
  });
  w.start("runner-c");
  try {
    await until(() => held, "the flush of the resend notice");
    assert.deepEqual(w.state.saved, { placed: true, receipt: false });
    const stop = waiting.stopNext();
    assert.equal(stop.id, "m1");
    assert.equal(await w.server.stopWaiting(held, stop.id), true);
  } finally {
    release.resolve();
  }
  const stopped = await w.settled("the stopped message's end", first.endedAt);
  assert.equal(w.tool.requests(), before, "no request for the stopped message after takeover");
  assert.deepEqual([stopped.state, stopped.outcome], ["stopped", "stopped"]);
  assert.equal((await runTimeline(w.server, RUN, ctx)).filter((one) => one.summary?.includes(SENT_AGAIN)).length, 1);
  await answeredOnce(w, stopped, before, false);
  assert.equal(w.tool.asked().at(-1).split("This one.").length - 1, 1);
  const answers = (await runTimeline(w.server, RUN, ctx)).filter((one) => one.kind === "final_answer");
  assert.equal(answers.length, 2, "only the first and the later message were answered");
});

for (const harness of ["claude-agent", "codex"]) {
  // The Stop in that window, on the field path: the runner lost after the mark, the next claim's start cut by the Stop.
  test(`${harness}: a Stop that cuts the next claim's computer start after a send was marked and lost: refused as possibly started, never sent again`, { timeout: 240_000 }, async (t) => {
    const w = await world(t, harness, { lose: true });
    const runnerA = w.start("runner-a");
    const first = await w.settled("the first turn's end");
    await runnerA.close();
    w.state.losing = true;
    const message = await w.server.runs.reopen(RUN, { kind: "steer", body: { text: "Say it again.", message_id: "m1" } });
    await w.server.flush?.();
    w.start("runner-b", 2_000);
    await until(() => w.state.lost === 1, "the take is lost with the runner");
    const sent = w.tool.requests();
    w.state.hold = true;
    w.start("runner-c", 2_000);
    await until(() => w.computers.starting === 1, "the next claim's computer start is held");
    await sendCommand(w.server, RUN, { kind: "stop" });
    const stopped = await w.settled("the stopped run settles", first.endedAt ?? 0);
    assert.equal(w.computers.cut, 1, "the Stop cut the start");
    assert.deepEqual([stopped.state, stopped.outcome], ["stopped", "stopped"], JSON.stringify(stopped));
    assert.equal((await w.rowOf(message.id)).refused, STOPPED_WHILE_SENDING);
    assert.equal(w.tool.requests(), sent, "it was never sent again");
  });
}

for (const harness of ["claude-agent", "codex"]) {
  // The runner is lost with the first turn's end unwritten, and the Stop comes while the next claim's computer starts. Waits
  // for the lost write, the held start and each end of the run; checks the order and count of the turns' starts and ends.
  test(`${harness}: a stopped run's open turn ends before the run does, and its next turn ends once`, { timeout: 240_000 }, async (t) => {
    const w = await world(t, harness, { lose: true, chosen: true });
    const marks = async () => {
      const row = await w.server.runs.get(RUN);
      const { entries } = await journalRecords(w.server.journal({ runId: RUN, runner: "reader", epoch: row.epoch, until: 0, from: row.state }), ctx);
      return entries.filter((entry) => entry.conversationId === ROOT_CONVERSATION_ID && [KINDS.turnStart, KINDS.turnEnd, KINDS.end].includes(entry.kind));
    };
    Object.assign(w.state, { losing: true, kind: KINDS.turnEnd });
    w.start("runner-a", 2_000);
    await until(() => w.state.lost === 1, "the turn's end is lost with the runner");
    w.state.hold = true;
    await until(() => w.computers.starting === 1, "the next claim's computer start is held");
    await sendCommand(w.server, RUN, { kind: "stop" });
    await w.server.flush?.();
    const stopped = await w.settled("the stopped run settles");
    assert.equal(w.computers.cut, 1, "the Stop cut the start");
    assert.deepEqual([stopped.state, stopped.outcome], ["stopped", "stopped"], JSON.stringify(stopped));
    const ended = await marks();
    assert.deepEqual(ended.map((entry) => entry.kind), [KINDS.turnStart, KINDS.turnEnd, KINDS.end]);
    assert.deepEqual([ended[1].data.status, ended[1].data.byPerson], ["interrupted", undefined]);
    await answeredOnce(w, stopped, w.tool.requests());
    assert.doesNotMatch(w.tool.asked().at(-1), /stopped your answer/, "a whole answer is not told as a stopped one");
    const kinds = (await marks()).map((entry) => entry.kind);
    assert.equal(kinds.filter((kind) => kind === KINDS.turnEnd).length, kinds.filter((kind) => kind === KINDS.turnStart).length, JSON.stringify(kinds));
    assert.ok(kinds.lastIndexOf(KINDS.turnEnd) > kinds.lastIndexOf(KINDS.turnStart), JSON.stringify(kinds));
  });
}
