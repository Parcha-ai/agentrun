// A run's start reads its input through the redaction matcher and the scrubber only as often as what it serves needs:
// an agent's start makes no whole-input cut its title never reads (runs-over-store.ts prepareLaunch: only a workflow's
// title is made of the input as shown), and a run's view counts each of its person's texts once, what is held of them
// (person-text.ts personSaid) and whether its input is clean (personClean) reading the same count of the same string.
// What either serves is the same: a held value in the question and in a workflow's title reads cut alike. Every value
// is synthetic, made fresh.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { forgetPersonText, personClean, personSaid, personTexts } from "../dist/person-text.js";
import { scanned } from "../dist/redact/match.js";
import { prepareLaunch } from "../dist/runs-over-store.js";
import { secretlintCalls } from "../dist/secret-cut.js";
import { servedSince } from "../dist/store-reads/journal.js";
import { agent, flowAgent, serve, withEnv } from "./support.mjs";

const KEY = `sk-ant-api03-${randomBytes(30).toString("base64url")}`;
const STOP = new Error("the test stops the start after its title");

/** prepareLaunch over `revision` with `input`, stopped at the first step after its title (its tools' env): the matcher's
 *  characters read before it, and the input a workflow's title was made of. */
async function untilTitle(revision, input) {
  const entry = { agent: { id: "agent-1", name: "Review" }, version: 1, revision };
  let shown;
  const deps = {
    runBodyIssues: () => [],
    inputIssuesOf: async () => [],
    told: (error) => error,
    explainRun: async (issues) => issues,
    readyFiles: async () => {},
    fallbackPlace: () => ({ mode: "runner" }),
    runnable: async () => {},
    serverSecrets: () => [KEY],
    workflowTitle: (name, input) => {
      shown = input;
      return name;
    },
    planeEnv: () => {
      throw STOP;
    },
  };
  const before = scanned.chars;
  await assert.rejects(prepareLaunch(deps, entry, { input }, { revision }), (error) => error === STOP);
  return { read: scanned.chars - before, shown };
}

test("an agent's start makes no whole-input cut before its title: only a workflow's title is made of the input as shown", async () => {
  const input = { content: `Use ${KEY} for the call.`, note: "a second field" };
  const agentic = await untilTitle({ id: "rev-1", kind: "agentic", body: { instructions: "Answer." } }, input);
  assert.equal(agentic.read, 0, "an agent's title is its first message, cut once below: nothing read whole for it");
  const flow = await untilTitle({ id: "rev-1", kind: "workflow", body: { workflow: {} } }, input);
  assert.ok(flow.read > 0, "a workflow's title is made of its input as shown, read whole");
  assert.deepEqual(flow.shown, { content: "Use [redacted] for the call.", note: "a second field" });
});

test("a run's view counts each of its person's texts once: what is held of them and whether the input is clean read one count of the same string, and a changed string or a forget counts again", async () => {
  const store = { origin: {}, runs: {} };
  const input = { content: `The task: STRIPE_KEY=sk_live_${randomBytes(12).toString("hex")} and then the rest.` };
  await personSaid(store, "run-1", personTexts({ input }, []), servedSince(store));
  // One scrub a string (secretlintCalls). Whether the input is clean reads its strings, its names among them, and the
  // input whole: of those only `content`, a name too short to be a person's text, was not counted before.
  let counted = secretlintCalls.count;
  assert.equal(await personClean(store, "run-1", input, servedSince(store)), false);
  assert.equal(secretlintCalls.count, counted + 1, "the question and the input whole are counted once: no second scrub");
  counted = secretlintCalls.count;
  assert.equal(await personClean(store, "run-1", input, servedSince(store)), false);
  assert.equal(secretlintCalls.count, counted, "read again: the run's verdict is kept, nothing counted");
  const changed = { content: `${input.content}!` };
  assert.equal(await personClean(store, "run-2", changed, servedSince(store)), false);
  assert.equal(secretlintCalls.count, counted + 1, "a question changed by one character is counted again, never read as the one before");
  assert.equal(forgetPersonText(store, "run-1"), true);
  counted = secretlintCalls.count;
  assert.equal(await personClean(store, "run-3", input, servedSince(store)), false);
  assert.equal(secretlintCalls.count, counted + 2, "a forget keeps no count: the name and the question are counted again");
});

/** What `server` serves of a run started by `start`: its 202 view and its read, each its title and input. */
async function servedOf(server, start) {
  const started = await start();
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const read = await server.api("GET", `/runs/${started.body.run_id}`);
  const of = (view) => ({ title: view.title, input: view.input });
  return { started: of(started.body), read: of(read.body) };
}

test("a held value in the question and in a workflow's title is served cut the same, in the start's 202 view and in its read", async (t) => {
  withEnv(t, { ANTHROPIC_API_KEY: KEY });
  const server = await serve(t, { runner: false });
  assert.equal((await server.api("POST", "/agents", agent("plain"))).status, 201);
  assert.equal((await server.api("POST", "/agents", flowAgent("flow"))).status, 201);
  // The 202 gives its caller back the input it sent (routes/run-create.ts inputAsSent); the read serves none of an input a cut
  // would change.
  const plainInput = { content: `Use ${KEY} for the call.` };
  assert.deepEqual(await servedOf(server, () => server.api("POST", "/agents/plain/runs", { input: plainInput })), {
    started: { title: "Use [redacted] for the call.", input: plainInput },
    read: { title: "Use [redacted] for the call.", input: null },
  });
  const flowInput = { question: `Use ${KEY} for the call.` };
  assert.deepEqual(await servedOf(server, () => server.api("POST", "/agents/flow/runs", { input: flowInput })), {
    started: { title: "flow: Use [redacted] for the call.", input: flowInput },
    read: { title: "flow: Use [redacted] for the call.", input: null },
  });
});
