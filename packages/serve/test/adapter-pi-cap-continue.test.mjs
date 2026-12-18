// pi through the adapter under the host's check: a turn that ends with no answer is asked once to go on, and that
// continue's request is admitted through the host's check (the run's one cap) like any other: asked twice, admitted
// twice, the empty answer stored before the continue and the continue's answer after it.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { closeOpenSessions, piAdapterSpec, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { queue, stores, until } from "./runner-support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { journalRecords, messagesOf } = await import("../dist/runner/journal-reader.js");
const { CONTINUE_WORDS } = await import("../dist/runner/loop-contract.js");
const TIMING = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 };
const quiet = { beforeIntent: async () => {}, beforeResult: async () => {} };
after(closeOpenSessions);

test("pi through the adapter: an empty answer's continue is a request the host's check admits, under the run's one cap", async (t) => {
  const opened = await stores({ runners: 1 });
  await queue(opened.server, "run-1");
  const requests = [];
  const asked = [];
  // The run's one cap, uncapped, each request it judged recorded by its turn.
  const runCap = { capUsd: () => undefined, modelOf: () => undefined, judged: (request) => void asked.push(request.turn) };
  // Nothing, until the request carries the continue: then an answer. (pi sends no empty answer back to the provider, so
  // the step is read off the request's words, not its count of answers.)
  const silent = scriptedOrigin([{ say: "" }], requests);
  const going = scriptedOrigin([{ say: "Went on." }, { say: "Went on." }]);
  const fetch = (url, init) => (String(init?.body ?? "").includes(CONTINUE_WORDS.slice(0, 40)) ? (requests.push(JSON.parse(String(init.body))), going(url, init)) : silent(url, init));
  const spec = piAdapterSpec({ script: [], tools: {}, hooks: quiet }, { fetch });
  const createLoop = createAdapterLoop(async (claim, run) => ({ ...(await spec(claim, run)), runCap }));
  const runner = startRunner({ store: opened.runners[0], createLoop, name: "runner-a", ...TIMING });
  t.after(() => runner.close());
  const row = await until(async () => {
    const now = await opened.server.runs.get("run-1");
    return ["ended", "failed"].includes(now.state) && now.runner === null && now;
  }, "the run ended", 15_000);
  assert.equal(row.state, "ended", JSON.stringify(row));
  assert.equal(requests.length, 2, "the empty answer's request, then the continue's");
  assert.equal(asked.length, 2, `the host's check was asked for both requests: ${JSON.stringify(asked)}`);
  const { entries } = await journalRecords(opened.server.journal({ runId: "run-1", runner: "reader", epoch: row.epoch, until: 0, from: row.state }), BACKGROUND_CONTEXT);
  const texts = messagesOf({ entries, tasks: [] }).map((message) => `${message.role}:${message.text}`);
  const asking = texts.findIndex((text) => text.endsWith(CONTINUE_WORDS) && !text.startsWith("model:"));
  assert.ok(asking > 0 && texts.indexOf("model:Went on.") > asking, `the continue, then its answer: ${JSON.stringify(texts)}`);
});
