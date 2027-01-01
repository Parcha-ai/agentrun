// unsentWhile: a Models whose requests are not sent while its check says so when each is made. Such a request ends only
// once its own abort signal aborts, as an aborted message with nothing sent; one with no signal ends aborted at once.
// One under way when the check begins to say so keeps an answer that ends well, and the cap's refusal; one that ends in
// another error ends aborted in the same way. Every other request, and every other member, is the wrapped Models' own.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";

const { unsentWhile } = await import("../dist/runner/unsent-models.js");
const { sessionProvider, sessionRequestOutcome } = await import("../dist/port-models.js");

const MODEL = { id: "faux-1", api: "anthropic-messages", provider: "faux" };
const ANSWER = { role: "assistant", content: [{ type: "text", text: "hi" }], api: MODEL.api, provider: MODEL.provider, model: MODEL.id, stopReason: "stop", timestamp: 0, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };

/** A Models stand-in that answers every request with ANSWER and counts what it was sent. */
function sending() {
  const sent = [];
  const models = {
    getModel: (provider, id) => (provider === MODEL.provider && id === MODEL.id ? MODEL : undefined),
    streamSimple(model, context, options) {
      sent.push({ kind: "streamSimple", options });
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({ type: "done", reason: "stop", message: ANSWER });
        stream.end(ANSWER);
      });
      return stream;
    },
    async completeSimple(model, context, options) {
      sent.push({ kind: "completeSimple", options });
      return ANSWER;
    },
  };
  return { models, sent };
}

const settledWithin = (promise, ms) => Promise.race([promise.then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), ms))]);

test("a request made while the check says send goes to the wrapped Models, and its answer is the wrapped one's", async () => {
  const { models, sent } = sending();
  const wrapped = unsentWhile(models, () => false);
  const stream = wrapped.streamSimple(MODEL, { messages: [] }, { signal: new AbortController().signal });
  assert.deepEqual(await stream.result(), ANSWER);
  assert.deepEqual(await wrapped.completeSimple(MODEL, { messages: [] }, {}), ANSWER);
  assert.deepEqual(sent.map((one) => one.kind), ["streamSimple", "completeSimple"]);
  assert.equal(wrapped.getModel(MODEL.provider, MODEL.id), MODEL, "every other member is the wrapped Models' own");
});

test("a request made while the check says unsent is never sent: it ends aborted only once its signal aborts", async () => {
  const { models, sent } = sending();
  const wrapped = unsentWhile(models, () => true);
  const abort = new AbortController();
  const stream = wrapped.streamSimple(MODEL, { messages: [] }, { signal: abort.signal });
  const message = stream.result();
  const completing = new AbortController();
  const completed = wrapped.completeSimple(MODEL, { messages: [] }, { signal: completing.signal });
  assert.equal(await settledWithin(message, 100), false, "the stream waits for its abort");
  assert.equal(await settledWithin(completed, 100), false, "so does a whole-message request");
  abort.abort();
  completing.abort();
  const events = [];
  for await (const event of stream) events.push(event);
  const ended = await message;
  assert.equal(ended.stopReason, "aborted");
  assert.deepEqual(ended.content, []);
  assert.equal(ended.usage.cost.total, 0);
  assert.deepEqual(events.map((event) => [event.type, event.reason]), [["error", "aborted"]]);
  assert.equal((await completed).stopReason, "aborted");
  assert.deepEqual(sent, [], "nothing reached the wrapped Models");
});

test("the check is read at each request: a request made before it says unsent is sent, one after is not", async () => {
  const { models, sent } = sending();
  let stopped = false;
  const wrapped = unsentWhile(models, () => stopped);
  await wrapped.completeSimple(MODEL, { messages: [] }, {});
  stopped = true;
  assert.equal((await wrapped.completeSimple(MODEL, { messages: [] }, {})).stopReason, "aborted", "no signal: aborted at once");
  assert.equal(sent.length, 1);
});

/** A Models stand-in whose one request ends as `end(message)` says. */
function underWay() {
  let end;
  const answer = new Promise((resolve) => (end = resolve));
  return {
    end: (message) => end(message),
    models: {
      streamSimple() {
        const stream = createAssistantMessageEventStream();
        void answer.then((message) => {
          stream.push(message.stopReason === "error" ? { type: "error", reason: "error", error: message } : { type: "done", reason: "stop", message });
          stream.end(message);
        });
        return stream;
      },
      completeSimple: () => answer,
    },
  };
}
const FAILED = { ...ANSWER, content: [], stopReason: "error", errorMessage: "broken off" };

for (const kind of ["streamSimple", "completeSimple"]) {
  const resultOf = async (sent) => (kind === "streamSimple" ? await sent.result() : await sent);

  test(`${kind}: a request under way when the check begins to say unsent ends aborted, at its abort, when it ends in an error`, async () => {
    const { models, end } = underWay();
    let stopped = false;
    const abort = new AbortController();
    const result = resultOf(unsentWhile(models, () => stopped)[kind](MODEL, { messages: [] }, { signal: abort.signal }));
    stopped = true;
    end(FAILED);
    assert.equal(await settledWithin(result, 100), false, "it waits for its abort");
    abort.abort();
    assert.equal((await result).stopReason, "aborted");
  });

  test(`${kind}: a request under way keeps its answer when it ends well, and its error while the check says send`, async () => {
    for (const [message, stop] of [[ANSWER, true], [FAILED, false]]) {
      const { models, end } = underWay();
      let stopped = false;
      const result = resultOf(unsentWhile(models, () => stopped)[kind](MODEL, { messages: [] }, { signal: new AbortController().signal }));
      stopped = stop;
      end(message);
      assert.equal(await settledWithin(result, 5_000), true, "it does not wait");
      assert.equal(await result, message);
    }
  });
}

test("streamSimple: a request under way whose stream throws ends in an error, in the throw's words", async () => {
  for (const at of ["events", "result"]) {
    const broken = createAssistantMessageEventStream();
    if (at === "events") broken[Symbol.asyncIterator] = async function* () { throw new Error("broken off"); };
    else {
      broken.end();
      broken.result = async () => { throw new Error("broken off"); };
    }
    const stream = unsentWhile({ streamSimple: () => broken }, () => false).streamSimple(MODEL, { messages: [] }, {});
    const events = [];
    for await (const event of stream) events.push(event.type);
    const { stopReason, errorMessage } = await stream.result();
    assert.deepEqual([events, stopReason, errorMessage], [["error"], "error", "broken off"]);
  }
});

test("the cap's refusal of a request under way is passed on, still marked as the cap's", async () => {
  let stopped = false;
  const models = createModels();
  models.setProvider(sessionProvider("anthropic-messages", { url: "http://127.0.0.1:9", key: "session" }, "faux-1", { provider: "faux", keyName: "K", reasoning: false, keepOutcome: true }));
  const fetch = async () => {
    stopped = true;
    return new Response(JSON.stringify({ error: { message: "at its cap", type: "agentrun_proxy" } }), { status: 400, headers: { "content-type": "application/json", "x-agentrun-request-outcome": "cap" } });
  };
  const context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] };
  const result = unsentWhile(models, () => stopped).streamSimple(models.getModel("faux", "faux-1"), context, { signal: new AbortController().signal, fetch }).result();
  assert.equal(await settledWithin(result, 5_000), true, "it does not wait");
  const message = await result;
  assert.equal(message.stopReason, "error");
  assert.deepEqual(sessionRequestOutcome(message), { kind: "refused", category: "cap" });
});
