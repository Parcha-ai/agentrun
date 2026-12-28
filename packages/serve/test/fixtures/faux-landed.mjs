// A faux model for the x-landed tests. Each person's message is one order: "Call <tool> with <json>" makes that call once,
// then answers; "Fail" ends the answer in a provider error and
// "Filter" in the provider's content filter stop (pi-ai's words for it); anything else is answered at once. Every answer ends with a
// json block, so an output schema is met and no second turn is asked.
import { noteRequest } from "./faux-requests.mjs";
const textOf = (message) => (typeof message?.content === "string" ? message.content : (message?.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join(""));
const ANSWER = 'Done.\n\n```json\n{"verdict":"ok"}\n```';

export default function reply(context, faux) {
  noteRequest(context);
  const asker = context.messages.findLastIndex((m) => m.role === "user");
  const asked = textOf(context.messages[asker]);
  if (context.messages.slice(asker + 1).some((m) => m.role === "toolResult")) return faux.message(ANSWER);
  const call = /^Call (\S+) with (\{[^\n]*\})/.exec(asked);
  if (call) return faux.message(faux.toolCall(call[1], JSON.parse(call[2])), { stopReason: "toolUse" });
  if (asked === "Fail") return faux.message("", { stopReason: "error", errorMessage: "the provider failed" });
  if (asked === "Filter") return faux.message("", { stopReason: "error", errorMessage: "Provider finish_reason: content_filter" });
  return faux.message(ANSWER);
}
