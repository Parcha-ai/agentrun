// Two messages sent while a run's computer starts, the first one's hand-over to the run's loop throwing once (a read it
// makes first failed, so the loop never had it): the model gets both on that claim, each once, the first one first. The
// same row for every program, through the real store, runner, dispatch and loop, against a stand-in model on loopback.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { closeOpenSessions } from "./conformance-pi-adapter.mjs";
import { model, PROGRAMS, RUN, SECOND, until, WORDS } from "./message-programs.mjs";
import { release, stores } from "./runner-support.mjs";
import { linkHarnesses } from "./support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { DATA_ENV } = await import("../dist/server-fs.js");
after(closeOpenSessions);

for (const harness of Object.keys(PROGRAMS)) test(`${harness}: a message whose first hand-over throws while the computer starts stays ahead of the next one`, { timeout: 90_000 }, async (t) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "message-order-"));
  const opened = await stores({ runners: 1, t });
  const { server, runners: [store] } = opened;
  let runner;
  let up;
  const started = new Promise((resolve) => (up = resolve));
  t.after(async () => {
    up();
    await runner?.close().catch(() => {});
    await release(opened);
    rmSync(dir, { recursive: true, force: true });
  });
  const program = PROGRAMS[harness];
  const llm = await model(t, []);
  llm.go();
  if (harness !== "pi") await linkHarnesses(dir);
  await server.agents.create({ id: "agent-2", name: "Agent" }, { id: "rev-2", kind: "agentic", body: { instructions: "Answer briefly.", harness, tools: ["read"] } });
  await server.runs.create({ id: RUN, agentId: "agent-2", revisionId: "rev-2" }, { body: { input: { content: "Say hello." }, title: "t", place: { mode: "runner" }, harness, model: program.model, ...(harness === "pi" ? { max_cost_usd: 5 } : {}) } });
  await server.flush?.();
  let starting = false;
  const deps = {
    env: { ...program.env(llm.url), [DATA_ENV]: dir }, data: dir, store, sealKey: Buffer.alloc(32, 7), journal: (claim) => store.journal(claim),
    routeOf: async () => ({ model: "faux-1", provider: { api: "anthropic-messages", origin: llm.url, credential: () => `routecredential${"r".repeat(12)}` }, fetch: globalThis.fetch, price: () => 0.1, cost: { input: 0, output: 50, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 1_000 }),
    computerForClaim: async () => {
      starting = true;
      await started;
      return { release: async () => {} };
    },
  };
  // The first message's first hand-over to the run's loop throws; every other one goes through.
  let claims = 0;
  let thrown = false;
  const handed = new Set();
  const dispatch = createDispatchLoop({ launchOf: (id) => store.runs.launch(id), resolve: (_, given) => {
    const factory = createAdapterLoop((claim, run) => program.spec(given, run, deps, claim));
    return (loopDeps) => {
      const loop = factory(loopDeps);
      const command = loop.command.bind(loop);
      loop.command = async (row) => {
        if (row.body.text === WORDS && !thrown) {
          thrown = true;
          throw new Error("the store was busy for a moment");
        }
        return command(row);
      };
      return loop;
    };
  } });
  const createLoop = (given) => {
    claims += 1;
    const loop = dispatch(given);
    const command = loop.command.bind(loop);
    loop.command = (row) => (handed.add(row.body.text), command(row));
    return loop;
  };
  runner = startRunner({ store, name: "runner-a", leaseMs: 30_000, renewEveryMs: 5_000, stopMarginMs: 5_000, createLoop });
  await until(() => starting, "the computer is starting");
  await sendCommand(server, RUN, { kind: "steer", body: { text: WORDS, message_id: "m-1" } });
  await sendCommand(server, RUN, { kind: "steer", body: { text: SECOND, message_id: "m-2" } });
  await until(() => thrown && handed.has(SECOND), "both messages are handed over, the first one's hand-over thrown");
  up();
  const messages = async () => (await server.commands(RUN, 0)).filter((one) => one.kind === "steer");
  await until(async () => {
    const run = await server.runs.get(RUN);
    return run.state === "ended" && run.runner === null && (await messages()).every((one) => one.takenAt !== null);
  }, "the run ended with both messages taken");
  const first = (words) => llm.seen.findIndex((request) => request.includes(words));
  const last = llm.seen.at(-1);
  assert.deepEqual([last.split(WORDS).length - 1, last.split(SECOND).length - 1], [1, 1], "the model has each once");
  assert.ok(first(WORDS) <= first(SECOND) && last.indexOf(WORDS) < last.indexOf(SECOND), `the model has the first one first: ${llm.seen.map((request) => `${request.includes(WORDS) ? "1" : ""}${request.includes(SECOND) ? "2" : ""}` || "-").join(" ")}`);
  assert.deepEqual((await messages()).map((one) => one.refused), [null, null]);
  assert.equal(claims, 1, "neither waited for another claim");
});
