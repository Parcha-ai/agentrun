// A translated route answers in Messages with an id of its own (`msg_`) in message_start, so the provider's id for the
// answer (pi-ai's `responseId`: OpenRouter's generation id) went nowhere, and a request a person stopped could not be
// looked up in OpenRouter's record of what it cost. The route passes it in one `ping` event, which Messages clients skip,
// as soon as pi-ai has it: the model proxy reads it from the start of the stream (openRouterGenerationOf).
// No network: the model is a scripted stream of pi-ai's events.
import assert from "node:assert/strict";
import { test } from "node:test";
import { openRouterGenerationOf } from "@parcha/agentrun-kernel/host";

const { messagesFetch } = await import("../dist/runner/model-route.js");
const { providerModels } = await import("../dist/model.js");

const KEY = `not-a-secret-${"provider-id"}`;
const GEN = "gen-1765396800-RouteIdAbCdEfGh";
const REQUEST = { model: "route", max_tokens: 256, stream: true, messages: [{ role: "user", content: "Think, then say hi." }] };
const USAGE = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 };
const TOOLS = [{ name: "read", description: "Read a file.", input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }];

/** pi-ai's models with one scripted answer. pi-ai's `partial` is the one message it fills as the provider's stream
 *  comes: its `start` comes before the provider's first chunk, so its id is set only from the next event on. */
const scripted = (events) => ({ streamSimple: () => (async function* () { yield* events; })() });
const target = async (fields = {}) => ({ ...(await providerModels({ OPENROUTER_API_KEY: KEY })).getModel("openrouter", "deepseek/deepseek-chat"), ...fields });

/** The route's answer to `request` on `models`, as Messages events in order. */
async function eventsOf(models, request = REQUEST, fields = {}) {
  const fetch = messagesFetch(models, await target(fields));
  const response = await fetch("https://model-route.invalid/v1/messages", { method: "POST", body: JSON.stringify(request) });
  const text = await response.text();
  const events = [...text.matchAll(/^data: (.*)$/gm)].map((m) => JSON.parse(m[1]));
  return { text, events };
}

/** One answer's events, its partial taking `id` once the provider's first chunk came (absent: none). */
function answer(id) {
  const partial = { content: [] };
  const filled = () => {
    if (id !== undefined) partial.responseId = id;
    return partial;
  };
  return [
    { type: "start", partial },
    { type: "thinking_start", contentIndex: 0, partial: filled() },
    { type: "thinking_delta", contentIndex: 0, delta: "Hmm.", partial },
    { type: "thinking_end", contentIndex: 0, partial },
    { type: "text_start", contentIndex: 1, partial },
    { type: "text_delta", contentIndex: 1, delta: "hi", partial },
    { type: "text_end", contentIndex: 1, partial },
    { type: "done", reason: "stop", message: { ...partial, usage: USAGE, stopReason: "stop" } },
  ];
}

test("the provider's id for the answer goes in one ping before its first block, and message_start keeps the route's own msg_ id", async () => {
  const { text, events } = await eventsOf(scripted(answer(GEN)));
  assert.deepEqual(events.map((e) => e.type), ["message_start", "ping", "content_block_start", "content_block_delta", "content_block_stop", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]);
  assert.match(events[0].message.id, /^msg_[0-9a-f]{32}$/, "message_start's id is the route's own");
  assert.deepEqual(events.filter((e) => e.type === "ping"), [{ type: "ping", responseId: GEN }], "one ping, with the provider's id");
  assert.equal(openRouterGenerationOf(text), GEN, "the model proxy reads OpenRouter's id from the stream");
});

test("an answer whose provider gave no id has no ping, and the model proxy finds no OpenRouter id in it", async () => {
  const { text, events } = await eventsOf(scripted(answer(undefined)));
  assert.equal(events.filter((e) => e.type === "ping").length, 0);
  assert.match(events[0].message.id, /^msg_/);
  assert.equal(openRouterGenerationOf(text), undefined);
});

test("an id pi-ai has only at the answer's end still goes in one ping, before its usage", async () => {
  const done = { type: "done", reason: "stop", message: { content: [{ type: "text", text: "hi" }], usage: USAGE, stopReason: "stop", responseId: GEN } };
  const { events } = await eventsOf(scripted([{ type: "start", partial: { content: [] } }, done]));
  const types = events.map((e) => e.type);
  assert.deepEqual(events.filter((e) => e.type === "ping"), [{ type: "ping", responseId: GEN }]);
  assert.ok(types.indexOf("ping") < types.indexOf("message_delta"), types.join(","));
});

test("a model that takes its tools as text, its reply read whole and maybe asked again: no id goes, each try being its own generation", async () => {
  // A broken call block is asked again: two tries, two generations. One try's record is not what the request cost, so the
  // route sends no id and a stopped request stays at its bound.
  const replies = [
    ["gen-1765396800-FirstTryAbCdEf", '<function_calls>\n<parameter name="zzz">1</parameter>\n</function_calls>'],
    ["gen-1765396800-SecondTryAbCdE", "hi"],
  ];
  let asked = 0;
  const models = {
    streamSimple: () => {
      const [id, text] = replies[asked++];
      const partial = { content: [], responseId: id };
      const reply = { content: [{ type: "text", text }], usage: USAGE, stopReason: "stop", responseId: id };
      return (async function* () {
        yield { type: "start", partial: { content: [] } };
        yield { type: "text_start", contentIndex: 0, partial };
        yield { type: "done", reason: "stop", message: reply };
      })();
    },
  };
  const { text, events } = await eventsOf(models, { ...REQUEST, tools: TOOLS }, { toolsAs: "text" });
  assert.equal(asked, 2, "asked again");
  assert.equal(events.filter((e) => e.type === "ping").length, 0);
  assert.equal(openRouterGenerationOf(text), undefined);
  assert.match(events[0].message.id, /^msg_/);
});
