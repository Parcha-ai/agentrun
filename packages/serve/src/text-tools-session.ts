// Tools as text on pi's own session client (port-models.ts sessionApi), for a gateway model whose catalog entry takes
// its tools as text (local-models.ts gatewayToolsAs): its tools go in its system prompt and every call and result in
// its history is written as text (runner/text-tools.ts toolsAsText), the request carries no `tools`, and the calls its
// reply writes are read back (callsOfText) into the tool calls pi runs. The session still speaks Responses to the run's
// model proxy, which sends it to the gateway on the run's own key and books it as any other request; only what the
// request says and how its answer is read change.
//
// Why: on particle-1 through serve's gateway, a native tool call's field whose schema gives it no shape (fal's run_model
// `input`, an object with no properties) arrived empty in most calls (seen 2026-12 in production traces), while fields
// with a declared shape beside it arrived whole, and the same arguments written by a codemode script did too. Written
// as text, the call is the model's own words, which serve reads (callsOfText) with nested JSON kept.
//
// The reply is read whole before pi sees any of it: its text may hold a call block, which pi must never show or keep as
// words the model said. A reply that opens a call block it never finishes (cut off, or a tag never closed) is asked
// again, up to TEXT_TOOL_TRIES requests, as the route's translation does (runner/model-route.ts); each request is
// booked by the proxy. The answer's tokens are the kept request's, the conversation's size as pi's turn budget reads it
// (runner/adapters/pi.ts turnFactsOf), and its cost is all of them together, what the timeline counts as spent
// (cap.ts costOf).
import { randomUUID } from "node:crypto";
import type { Api, AssistantMessage, AssistantMessageEventStream, Context, Model, ToolCall, TranscriptContext } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { getCurrentSystemPrompt, getCurrentTools, normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { callsOfText, type PiContext, toolsAsText } from "./runner/text-tools.js";

/** How many requests one turn asks at most when its reply opens a call block that holds no call it can read. */
export const TEXT_TOOL_TRIES = 3;

type Start<O> = (model: Model<Api>, context: TranscriptContext, options?: O) => AssistantMessageEventStream;

/** The final message of one request: its done message, or its error, read to the end. */
async function finalOf(events: AssistantMessageEventStream): Promise<{ done: AssistantMessage; reason: string } | { error: AssistantMessage; reason: string }> {
  for await (const _event of events) { /* read to its end */ }
  // Its result, not its last event: a wrapper's result marks the message first (port-models.ts withRequestOutcome, a
  // refusal by the run's cap), and the same message object is what this answer passes on.
  const message = await events.result();
  return message.stopReason === "error" || message.stopReason === "aborted" ? { error: message, reason: message.stopReason } : { done: message, reason: message.stopReason };
}

type Cost = AssistantMessage["usage"]["cost"];

/** `a` and `b` together: what a turn asked twice cost. A re-asked request sends the same conversation again, so only its
 *  cost adds up: its tokens counted twice would read as a conversation twice its size. */
function costs(a: Cost, b: Cost): Cost {
  return { input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite, ...(a.total !== undefined && b.total !== undefined ? { total: a.total + b.total } : {}) } as Cost;
}

/** An id for a call read from text, in the Responses form pi-ai writes (`<call_id>|<item id>`). */
const callId = (): string => {
  const id = randomUUID().replace(/-/g, "").slice(0, 24);
  return `call_${id}|fc_${id}`;
};

/** `start` (a session client's stream or streamSimple) taking its tools as text: a request that offers tools has them
 *  written into its system prompt and its history (toolsAsText), and its reply's calls read back as tool calls; one
 *  that offers none goes as it is. `refuse`: a check of the request as it will be sent, the rewritten one, whose answer
 *  (a stream) is the request's in its place, unsent (port-models.ts roomRefusal: the room it leaves for an answer). */
export function toolsAsTextStream<O>(start: Start<O>, refuse?: (model: Model<Api>, context: TranscriptContext, options?: O) => AssistantMessageEventStream | undefined): Start<O> {
  return (model, context, options) => {
    // pi-ai carries the prompt and tools in the transcript's system messages: the tools now offered, and the prompt with
    // every later instruction folded in, are what those replay to (one system message leads what is sent, no tools).
    const tools = getCurrentTools(context.messages) as NonNullable<PiContext["tools"]>;
    if (!tools.length) return refuse?.(model, context, options) ?? start(model, context, options);
    const flat = toolsAsText({ systemPrompt: getCurrentSystemPrompt(context.messages), messages: context.messages.filter((message) => message.role !== "system") as PiContext["messages"], tools });
    const asked = normalizeContext(flat as unknown as Context);
    const refused = refuse?.(model, asked, options);
    if (refused) return refused;
    const outer = createAssistantMessageEventStream();
    void (async () => {
      let spent: Cost | undefined;
      for (let attempt = 1; ; attempt++) {
        const final = await finalOf(start(model, asked, options));
        if ("error" in final) {
          if (spent) final.error.usage = { ...final.error.usage, cost: costs(spent, final.error.usage.cost) };
          outer.push({ type: "error", reason: final.reason as "error" | "aborted", error: final.error });
          break;
        }
        const message = final.done;
        spent = spent ? costs(spent, message.usage.cost) : message.usage.cost;
        const said = message.content.filter((part) => part.type === "text").map((part) => part.text).join("");
        // A reply cut at its output limit may stop inside a call: a call block in it is never run, it is broken.
        const parsed = callsOfText(said, tools);
        const read = message.stopReason === "length" && (parsed.calls.length > 0 || parsed.broken) ? { text: said.trim(), calls: [], broken: true } : parsed;
        if (read.broken && attempt < TEXT_TOOL_TRIES) continue;
        const thinking = message.content.filter((part) => part.type === "thinking");
        const calls: ToolCall[] = read.calls.map((call) => ({ type: "toolCall", id: callId(), name: call.name, arguments: call.arguments as ToolCall["arguments"] }));
        const content = [...thinking, ...(read.text ? [{ type: "text" as const, text: read.text }] : []), ...calls];
        const answer: AssistantMessage = { ...message, content, usage: { ...message.usage, cost: spent }, stopReason: calls.length ? "toolUse" : message.stopReason === "toolUse" ? "stop" : message.stopReason };
        // pi reads each block as a stream does: its start, its whole value at once, its end.
        const partial: AssistantMessage = { ...answer, content: [] };
        outer.push({ type: "start", partial });
        content.forEach((block, contentIndex) => {
          partial.content.push(block);
          if (block.type === "thinking") {
            outer.push({ type: "thinking_start", contentIndex, partial });
            outer.push({ type: "thinking_delta", contentIndex, delta: block.thinking, partial });
            outer.push({ type: "thinking_end", contentIndex, content: block.thinking, partial });
          } else if (block.type === "text") {
            outer.push({ type: "text_start", contentIndex, partial });
            outer.push({ type: "text_delta", contentIndex, delta: block.text, partial });
            outer.push({ type: "text_end", contentIndex, content: block.text, partial });
          } else {
            outer.push({ type: "toolcall_start", contentIndex, partial });
            outer.push({ type: "toolcall_delta", contentIndex, delta: JSON.stringify(block.arguments), partial });
            outer.push({ type: "toolcall_end", contentIndex, toolCall: block, partial });
          }
        });
        outer.push({ type: "done", reason: answer.stopReason as "stop" | "length" | "toolUse", message: answer });
        break;
      }
      outer.end();
    })().catch((error: unknown) => {
      const failed: AssistantMessage = { role: "assistant", api: model.api, provider: model.provider, model: model.id, content: [], stopReason: "error", timestamp: Date.now(), errorMessage: String((error as Error)?.message ?? error), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      outer.push({ type: "error", reason: "error", error: failed });
      outer.end();
    });
    return outer;
  };
}
