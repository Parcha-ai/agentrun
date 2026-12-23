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
import { linkHarnesses } from "./support.mjs";

const { openSqliteStore } = await import("../dist/store/sqlite/store.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { CONFORMANCE_TIMING } = await import("../dist/runner/conformance/harness.js");
const { cliRunSpecFromLaunch } = await import("../dist/runner/cli-run-spec.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { CODEX_STANDIN_ENV } = await import("../dist/adapters.js");
const { DATA_ENV } = await import("../dist/server-fs.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");
const { WITHDRAWN_BY_STOP } = await import("../dist/store/store.js");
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

for (const harness of Object.keys(TOOLS)) {
  test(`${harness}: a message, then a Stop while the new computer starts: the message is never run, the run reads stopped, no computer stays up, and a new message is answered once and alone`, { timeout: 240_000 }, async (t) => {
    const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "stop-before-turn-"));
    const server = await openSqliteStore({ dataDir: dir, role: "server" });
    const store = await openSqliteStore({ dataDir: dir, role: "runner" });
    let runner;
    t.after(async () => {
      await runner?.close().catch(() => {});
      await store.close().catch(() => {});
      await server.close().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    });
    const tool = await TOOLS[harness](t, dir);
    await server.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer briefly.", harness, tools: ["read"] } });
    await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Say hello." }, title: "t", place: { mode: "runner" }, harness, model: tool.model, ...(harness === "pi" ? { max_cost_usd: 5 } : {}) } });
    await server.flush?.();

    // The computer: made at each claim; from `holding` on, its start waits for the test.
    const computers = { made: 0, released: 0, starting: 0 };
    let holding = false;
    let letGo;
    const gate = new Promise((resolve) => (letGo = resolve));
    const deps = {
      env: tool.env, data: dir, journal: (claim) => store.journal(claim), store, sealKey: Buffer.alloc(32, 7),
      routeOf: async () => tool.route ?? assert.fail("a CLI run takes no pi route"),
      // The start waits for the test, and a Stop ends the wait at once, as a real start's signal does (a first image pull).
      computerForClaim: async (_run, _store, options) => {
        if (holding) {
          computers.starting += 1;
          const cut = new Promise((resolve) => (options?.signal?.aborted ? resolve("cut") : options?.signal?.addEventListener("abort", () => resolve("cut"), { once: true })));
          if ((await Promise.race([gate, cut])) === "cut") throw Object.assign(new Error("the start was cut by the Stop"), { name: "AbortError" });
        }
        computers.made += 1;
        return { release: async () => void (computers.released += 1) };
      },
    };
    const start = (name) => startRunner({ store, name, ...CONFORMANCE_TIMING, leaseMs: 30_000, stopMarginMs: 5_000, createLoop: createDispatchLoop({ launchOf: (runId) => store.runs.launch(runId), resolve: (given_, given) => (given_ === harness ? createAdapterLoop((claim, run) => tool.spec(given, run, deps, claim)) : undefined) }) });
    runner = start("runner-a");
    const settled = (what, after = 0) => until(async () => { const row = await server.runs.get(RUN); return ["ended", "failed", "stopped"].includes(row.state) && row.runner === null && (row.endedAt ?? 0) > after && row; }, what);

    const first = await settled("the first turn's end");
    assert.equal(first.state, "ended", JSON.stringify(first));
    const asked = tool.requests();

    // The message and the Stop both reach the store before any runner claims the run again (the computer's start, here, is
    // what keeps it from the loop): the claim finds the message and the Stop together.
    await runner.close();
    const message = await server.runs.reopen(RUN, { kind: "steer", body: { text: "Not this one.", message_id: "m1" } });
    await sendCommand(server, RUN, { kind: "stop" });
    await server.flush?.();
    holding = true;
    runner = start("runner-b");
    await until(() => computers.starting > 0, "the new computer's start is held");
    letGo();
    const stopped = await settled("the stopped run settles", first.endedAt ?? 0);
    assert.deepEqual([stopped.state, stopped.outcome], ["stopped", "stopped"], JSON.stringify(stopped));
    const row = (await server.commands(RUN, 0)).find((one) => one.id === message.id);
    // Either order of the loop's two reads is fine, never a run after the Stop: the message withdrawn at the Stop's end, or
    // taken as the turn began and stopped with it (no model request is made for it either way).
    assert.ok(row.refused === WITHDRAWN_BY_STOP || (row.refused === null && row.takenAt !== null), `withdrawn, or taken and stopped: ${JSON.stringify(row)}`);
    assert.equal(tool.requests(), asked, "the message never reached the tool: no model request since the first turn");
    await until(() => computers.released >= computers.made, "every computer made is released");
    assert.equal(computers.released, computers.made, `no computer stays up: ${JSON.stringify(computers)}`);

    // A new message after it opens the run and is answered once, alone.
    holding = false;
    await server.runs.reopen(RUN, { kind: "steer", body: { text: "This one.", message_id: "m2" } });
    await server.flush?.();
    const second = await settled("the new message's end", stopped.endedAt ?? 0);
    assert.equal(second.state, "ended", JSON.stringify(second));
    assert.equal(tool.requests(), asked + 1, "the new message was answered once");
    const said = (await runTimeline(server, RUN, ctx)).filter((one) => one.kind === "user_message").map((one) => one.text);
    assert.deepEqual(said, row.refused === null ? ["Say hello.", "Not this one.", "This one."] : ["Say hello.", "This one."], `the withdrawn message is nowhere on the timeline: ${JSON.stringify(said)}`);
    if (row.refused !== null) assert.ok(!tool.asked().slice(asked).join("\n").includes("Not this one."), "the withdrawn message was never sent to the model");
    await until(() => computers.released >= computers.made, "the last computer is released");
    assert.equal(computers.released, computers.made, JSON.stringify(computers));
  });
}
