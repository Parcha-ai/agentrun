// A model gateway's answers, as OpenRouter's or a LiteLLM proxy's: OpenAI Responses, Anthropic Messages and OpenAI Chat
// Completions, each streamed (`stream: true`) or one JSON answer, with its usage, for faux-gateway.mjs (the serve tests).
// Each writer takes the response, the request's body, the answer's text (or a tool call), its usage and whether to stream.
const sse = (res, events, { named = false, done = false } = {}) => {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  for (const event of events) res.write(`${named ? `event: ${event.type}\n` : ""}data: ${JSON.stringify(event)}\n\n`);
  res.end(done ? "data: [DONE]\n\n" : "");
};
const json = (res, value) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));

/** `text` as a list of texts, each a list of strings. */
const textsOf = (text) => [text].flat().map((one) => [one].flat());

/** A Responses answer of `text` (textsOf), each text in a message of its own. */
export function responses(res, body, text, usage, stream) {
  const texts = textsOf(text);
  const items = texts.map((strings, at) => ({ type: "message", id: `msg_faux_${at + 1}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: strings.join(""), annotations: [] }] }));
  const response = { id: "resp_faux_1", object: "response", status: "completed", model: body?.model, output: items, usage: { input_tokens: usage.input, output_tokens: usage.output, total_tokens: usage.input + usage.output, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } };
  if (!stream) return json(res, response);
  sse(res, [
    { type: "response.created", response: { ...response, status: "in_progress", output: [], usage: null } },
    ...items.flatMap((item, at) => [
      { type: "response.output_item.added", output_index: at, item: { ...item, status: "in_progress", content: [] } },
      ...texts[at].map((delta) => ({ type: "response.output_text.delta", item_id: item.id, output_index: at, content_index: 0, delta })),
      { type: "response.output_item.done", output_index: at, item },
    ]),
    { type: "response.completed", response },
  ], { done: true });
}

/** A Messages answer's usage: its input and output, and the prompt cache's writes and reads. */
const messagesCounts = (usage) => ({ input_tokens: usage.input, cache_creation_input_tokens: usage.cacheWrite, cache_read_input_tokens: usage.cacheRead, output_tokens: usage.output });

/** A Messages answer of `text` (textsOf), each text in a block of its own. */
export function messages(res, body, text, usage, stream) {
  const counts = messagesCounts(usage);
  const message = { id: "msg_faux_1", type: "message", role: "assistant", model: body?.model, content: textsOf(text).map((strings) => ({ type: "text", text: strings.join("") })), stop_reason: "end_turn", stop_sequence: null, usage: counts };
  if (!stream) return json(res, message);
  sse(res, [
    { type: "message_start", message: { ...message, content: [], stop_reason: null, usage: { ...counts, output_tokens: 1 } } },
    ...textsOf(text).flatMap((strings, index) => [
      { type: "content_block_start", index, content_block: { type: "text", text: "" } },
      ...strings.map((text) => ({ type: "content_block_delta", index, delta: { type: "text_delta", text } })),
      { type: "content_block_stop", index },
    ]),
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: counts },
    { type: "message_stop" },
  ], { named: true });
}

/** A Responses answer that is one function call: `call.name` with `call.input` as its arguments, under `call.id` when it
 *  names one (a run's second call needs its own). */
export function responsesCall(res, body, call, usage, stream) {
  const args = JSON.stringify(call.input ?? {});
  // `custom`: a freeform tool's call (Codex's code mode `exec`), its input as it is.
  const item = call.custom
    ? { type: "custom_tool_call", id: `ctc_${call.id ?? "faux_1"}`, call_id: call.id ?? "call_faux_1", name: call.name, input: call.input, status: "completed" }
    : { type: "function_call", id: `fc_${call.id ?? "faux_1"}`, call_id: call.id ?? "call_faux_1", ...(call.namespace ? { namespace: call.namespace } : {}), name: call.name, arguments: args, status: "completed" };
  const response = { id: "resp_faux_1", object: "response", status: "completed", model: body?.model, output: [item], usage: { input_tokens: usage.input, output_tokens: usage.output, total_tokens: usage.input + usage.output, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } };
  if (!stream) return json(res, response);
  sse(res, [
    { type: "response.created", response: { ...response, status: "in_progress", output: [], usage: null } },
    ...(call.custom ? [] : [
      { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", arguments: "" } },
      { type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: args },
      { type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: args },
    ]),
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response },
  ], { done: true });
}

/** A Messages answer that is one tool_use block: `call.name` with `call.input`. */
export function messagesCall(res, body, call, usage, stream) {
  const counts = messagesCounts(usage);
  // A call may name its id: the CLI answers each id once, so a second call in a run needs its own. Its message's id goes
  // with it: the CLI takes answers of one id for one message.
  const block = { type: "tool_use", id: call.id ?? "toolu_faux_1", name: call.name, input: call.input ?? {} };
  const message = { id: call.id ? `msg_${call.id}` : "msg_faux_1", type: "message", role: "assistant", model: body?.model, content: [block], stop_reason: "tool_use", stop_sequence: null, usage: counts };
  if (!stream) return json(res, message);
  sse(res, [
    { type: "message_start", message: { ...message, content: [], stop_reason: null, usage: { ...counts, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { ...block, input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: counts },
    { type: "message_stop" },
  ], { named: true });
}

export function chat(res, body, text, usage, stream) {
  const counts = { prompt_tokens: usage.input, completion_tokens: usage.output, total_tokens: usage.input + usage.output, prompt_tokens_details: { cached_tokens: 0 } };
  const base = { id: "chatcmpl_faux_1", created: 0, model: body?.model };
  if (!stream) return json(res, { ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage: counts });
  sse(res, [
    { ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] },
    { ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: counts },
  ], { done: true });
}

/** Gemini's API (generateContent, streamGenerateContent with `alt=sse`): a text answer and its usage. */
export function gemini(res, body, text, usage, stream) {
  const answer = { candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP", index: 0 }], usageMetadata: { promptTokenCount: usage.input, candidatesTokenCount: usage.output, totalTokenCount: usage.input + usage.output }, modelVersion: body?.model ?? "faux" };
  if (!stream) return json(res, answer);
  sse(res, [answer]);
}

let answers = 0;

/** A streamed answer that began and never ends: its first words, on a connection the test or the client closes. */
export function begun(res, body, text, route) {
  // An id of its own, as each message of a real API has: a client tells one answer's pieces from the next's by it.
  const id = `msg_faux_begun_${(answers += 1)}`;
  res.writeHead(200, { "content-type": "text/event-stream" });
  const events = route === "messages"
    ? [
        { type: "message_start", message: { id: id, type: "message", role: "assistant", model: body?.model, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
      ]
    : [
        { type: "response.created", response: { id: "resp_faux_1", object: "response", status: "in_progress", model: body?.model, output: [], usage: null } },
        { type: "response.output_item.added", output_index: 0, item: { type: "message", id: id, role: "assistant", status: "in_progress", content: [] } },
        { type: "response.output_text.delta", item_id: id, output_index: 0, content_index: 0, delta: text },
      ];
  for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}
