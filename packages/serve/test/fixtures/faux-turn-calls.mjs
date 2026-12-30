// A faux model that makes the tool calls each message of the run lists, one after another: a message with a line that ends
// in `Calls <json>`, a JSON list of [tool, args] pairs, whatever the server adds around it (the last such line counts). Once they are answered, its
// answer is what it was told, as JSON: its system prompt, every message that is no tool's answer, and the turn's answers.
const textOf = (message) => (typeof message?.content === "string" ? message.content : (message?.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join(""));

const listedIn = (message) => (message.role === "user" ? [...textOf(message).matchAll(/Calls (\[.*\])$/gm)].at(-1)?.[1] : undefined);
const systemOf = (context) => [context.systemPrompt, ...context.messages.filter((m) => m.role === "system").flatMap((m) => [textOf(m), ...Object.values(m.sections ?? {}).map((one) => textOf({ content: one }))])].filter(Boolean).join("\n");

export default function reply(context, faux) {
  const at = context.messages.findLastIndex((message) => listedIn(message) !== undefined);
  const calls = at < 0 ? [] : JSON.parse(listedIn(context.messages[at]));
  const answers = context.messages.slice(at + 1).filter((m) => m.role === "toolResult").map(textOf);
  if (answers.length < calls.length) return faux.message(faux.toolCall(...calls[answers.length]), { stopReason: "toolUse" });
  return faux.message(JSON.stringify({ system: systemOf(context), told: context.messages.filter((m) => m.role === "user").map(textOf), answers }));
}
