import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createServer } from "node:http";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { serve } from "./support.mjs";
import { timelineRenders } from "../dist/store-reads/journal.js";

const ROOT = 1;
const AT = Date.UTC(2026, 0, 2);

/** Run `id` of agent `agentId`, its journal `pairs` tool calls, the last with a result of `bigBytes`. */
export async function seedRun(store, id, { agentId = "kept-agent", pairs = 1, bigBytes = 0, answer = "Done.", costUsd = 0.01, ...more } = {}) {
  if (!(await store.agents.get(agentId))) await store.agents.create({ id: agentId, name: agentId }, { id: `rev-${agentId}`, kind: "agentic", body: { instructions: "Answer." } });
  await store.runs.create({ id, agentId, revisionId: `rev-${agentId}` }, { body: { input: { message: "Go." }, title: "Kept", place: { mode: "runner" } } });
  return end(store, id, { pairs, bigBytes, answer, costUsd, ...more });
}

export async function end(store, id, { pairs = 1, bigBytes = 0, answer = "Done.", costUsd = 0.01, ...more } = {}) {
  const usage = "usage" in more ? more.usage : { cost: { total: 0.01 } };
  const claim = more.claim ?? (await store.claim(id, "runner-a", { leaseMs: 600_000 }));
  const journal = store.journal(claim);
  const entry = async (kind, message) => ({ type: "entry", value: { id: await journal.mintId(), conversationId: ROOT, kind, model: [{ ...message, timestamp: AT }] } });
  let writes = [{ type: "conversation", value: { id: ROOT } }, await entry("pi.user", { role: "user", content: "Go." })];
  for (let n = 1; n <= pairs; n++) {
    writes.push(await entry("pi.assistant", { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: `c${n}`, name: "bash", arguments: { command: `cat ${n}` } }], usage: { cost: { total: 0 } } }));
    writes.push(await entry("pi.tool-result", { role: "toolResult", toolCallId: `c${n}`, toolName: "bash", content: [{ type: "text", text: n === pairs && bigBytes ? "line of output\n".repeat(Math.ceil(bigBytes / 15)).slice(0, bigBytes) : "ok" }], isError: false }));
    if (writes.length >= 1_000) await commitWrites(journal, writes.splice(0), BACKGROUND_CONTEXT);
  }
  writes.push(await entry("pi.assistant", { role: "assistant", stopReason: "stop", content: [{ type: "text", text: answer }], ...(usage ? { usage } : {}) }));
  await commitWrites(journal, writes, BACKGROUND_CONTEXT);
  // A live fixture stays claimed. Its caller can append after timing the unchanged read.
  if (more.live) return async () => {
    const next = await entry("pi.assistant", { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Updated." }], usage });
    await commitWrites(journal, [next], BACKGROUND_CONTEXT);
  };
  await store.runs.update(claim, { state: "ended", outcome: "completed", summary: answer, costUsd, endedAt: AT + 1_000 });
  return id;
}

/** The requests a server served() answers, each in this context from its start to its end: what a request does, and only
 *  that. The server also reads an ended run on its own, in the background and at its own pace: its listing (run-listing.ts,
 *  built from its view once the end's write moved its mark, as late as the lister's next pass) and its end's notice
 *  (server.ts tellEnd). Those are no read of the run, so workOf counts none of them. */
const requests = new AsyncLocalStorage();

/** A test's server whose listener runs each request in `requests`. */
export async function served(t, options) {
  const listener = createServer();
  const emit = listener.emit;
  listener.emit = function (event, ...args) {
    return event === "request" ? requests.run(true, () => emit.call(this, event, ...args)) : emit.call(this, event, ...args);
  };
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve)); // key-gate: loopback-rule the test's own loopback listener
  t.after(() => new Promise((resolve) => (listener.listening ? listener.close(() => resolve()) : resolve())));
  return serve(t, { ...options, listener });
}

/** What `run`'s requests to a served() server read of any journal and rendered, of every store in this process. */
export async function workOf(store, run) {
  const proto = Object.getPrototypeOf(store);
  const readJournal = proto.readJournal;
  assert.equal(typeof readJournal, "function", "the store's class reads journals");
  const work = { journals: 0, renders: 0 };
  proto.readJournal = function (...args) {
    if (requests.getStore()) work.journals++;
    return readJournal.apply(this, args);
  };
  timelineRenders.seen = () => requests.getStore() && work.renders++;
  try {
    await requests.run(true, () => run(work));
  } finally {
    proto.readJournal = readJournal;
    timelineRenders.seen = undefined;
  }
  return work;
}
