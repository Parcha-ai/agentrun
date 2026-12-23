// A person's message to an ended run, then a Stop while the run's new computer is still starting (its start is held back
// here, as a slow vendor holds it): the message never reaches the tool (store/sqlite/run-patch.ts refuseLeftovers withdraws
// it), the run reads stopped, every computer made is released, and a new message after the stop is answered once and
// alone. pi runs on a scripted model; claude-agent on the pinned SDK against a fake Anthropic; codex on app-server's
// stand-in against a Responses gateway on loopback. The computer is the claim's (adapter-run-spec.ts, awaited while the
// spec is built, before any session is opened or any message is sent).
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fakeAnthropic } from "@parcha/agentrun-harness-claude/testing";
import { copyStandIn } from "../../run-adapters-codex/test/stand-in.mjs";
import { closeOpenSessions, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { stranger } from "./fixtures/stranger.mjs";
import { linkHarnesses } from "./support.mjs";

const { openSqliteStore } = await import("../dist/store/sqlite/store.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { cliRunSpecFromLaunch } = await import("../dist/runner/cli-run-spec.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { CODEX_STANDIN_ENV } = await import("../dist/adapters.js");
const { DATA_ENV } = await import("../dist/server-fs.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");
const { STOPPED_WHILE_SENDING, WITHDRAWN_BY_STOP } = await import("../dist/store/store.js");
const { Fenced } = await import("../dist/store/index.js");
const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");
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
  const server = createServer(async (req, res) => {
    // Another program's probe of the fresh port is no request of the run's.
    if (stranger(req, res, { own: (path, method) => method === "POST" && path === "/v1/responses" })) return;
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push(body);
    const events = [{ type: "response.output_text.delta", delta: text }, { type: "response.completed", response: { usage: { input_tokens: 10, output_tokens: 5 } } }];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { seen, origin: `http://127.0.0.1:${server.address().port}` };
}

/** Each tool: its model, env, what it was asked (a count and the texts), and the spec its loop runs. */
const TOOLS = {
  pi: async () => {
    const requests = [];
    const route = { model: "faux-1", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => `routecredential${"r".repeat(12)}` }, fetch: scriptedOrigin([{ say: "First answer." }, { say: "Second answer." }], requests), price: () => 0.1, cost: { input: 0, output: 50, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 1_000 };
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
    return { model: { provider: "openai", modelId: "gpt-test" }, env: { [CODEX_STANDIN_ENV]: JSON.stringify({ command: process.execPath, args: [standIn], env: { FAKE_CODEX_MODEL: "remote" } }), AGENT_MODEL_BASE_URL: gateway.origin, AGENT_MODEL: "gpt-test", AGENT_MODEL_API_KEY: `not-a-secret-${"gateway"}`, AGENT_MODEL_PRICE: "1,2,0.5" }, requests: () => gateway.seen.length, asked: () => [...gateway.seen], spec: cliRunSpecFromLaunch };
  },
};

const SENT_AGAIN = "Your message was sent again after the runner restarted";

/** One tool's run through a runner: its stores and tool, the claim's computer (counted; from `hold` on, its start waits for
 *  the test, and ends only on the claim's signal or `letGo`), and `start(name)` for a runner of its own. `lose`: a hook
 *  that makes the runner's commit of a message entry (the take of a CLI's follow-up) fail once, as a lost runner leaves it. */
async function world(t, harness, { lose = false } = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "stop-before-turn-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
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
  const state = { hold: false, losing: false, lost: 0 };
  let letGo;
  const gate = new Promise((resolve) => (letGo = resolve));
  const wrap = (claim) => {
    const journal = store.journal(claim);
    if (!lose) return journal;
    return new Proxy(journal, { get(target, key) {
      if (key !== "commit") return typeof target[key] === "function" ? target[key].bind(target) : target[key];
      return async (batches, ...rest) => {
        if (state.losing && batches.some((batch) => batch.some((write) => write.type === "entry" && write.value.kind === "agentrun.message"))) {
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
        computers.starting += 1;
        const cut = new Promise((resolve) => (options?.signal?.aborted ? resolve("cut") : options?.signal?.addEventListener("abort", () => resolve("cut"), { once: true })));
        if ((await Promise.race([gate, cut])) === "cut") {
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
    const dispatch = createDispatchLoop({ launchOf: async (runId) => { if (state.hold) await handedOver; return store.runs.launch(runId); }, resolve: (given_, given) => (given_ === harness ? createAdapterLoop((claim, run) => tool.spec(given, run, deps, claim)) : undefined) });
    const running = startRunner({ store: runnerStore, name, leaseMs, renewEveryMs: Math.min(10_000, leaseMs / 6), stopMarginMs: Math.min(5_000, leaseMs / 3), createLoop: (loopDeps) => {
      const loop = dispatch(loopDeps);
      const command = loop.command.bind(loop);
      loop.command = async (row) => {
        if (row.kind === "steer") handed();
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

// A CLI's follow-up on a reopened run is marked before it is sent and taken after (the record's message entry). A runner lost
// between the two leaves the mark and the row untaken.
for (const harness of ["claude-agent", "codex"]) {
  test(`${harness}: a runner lost after the send was marked and before its row was taken: the next claim sends the message again, once, and says so`, { timeout: 240_000 }, async (t) => {
    const w = await world(t, harness, { lose: true });
    const runnerA = w.start("runner-a");
    const first = await w.settled("the first turn's end");
    const asked = w.tool.requests();
    await runnerA.close();
    w.state.losing = true;
    const message = await w.server.runs.reopen(RUN, { kind: "steer", body: { text: "Say it again.", message_id: "m1" } });
    await w.server.flush?.();
    w.start("runner-b", 2_000);
    await until(() => w.state.lost === 1, "the take is lost with the runner");
    w.start("runner-c", 2_000);
    const second = await w.settled("the message's end", first.endedAt ?? 0);
    assert.equal(second.state, "ended", JSON.stringify(second));
    const row = await w.rowOf(message.id);
    assert.ok(row.takenAt !== null && row.refused === null, JSON.stringify(row));
    const said = (await runTimeline(w.server, RUN, ctx)).map((one) => `${one.kind}:${one.text ?? one.summary ?? ""}`);
    assert.ok(said.some((line) => line.includes(SENT_AGAIN)), `the run says it was sent again: ${JSON.stringify(said)}`);
    assert.equal(said.filter((line) => line === "user_message:Say it again.").length, 1, "its words once on the timeline");
    assert.ok(w.tool.requests() > asked, "the message was answered");
  });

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
