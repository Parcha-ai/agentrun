// A workflow's model node that uses the app tool its instructions name ("Use <tool> with <json>."): it calls it once by
// the name it was offered, then submits `{ answer }`: the tools it was offered, then what the call answered.
const textOf = (message) => (typeof message?.content === "string" ? message.content : (message?.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join(""));

export default function reply(context, faux) {
  const call = (name, args) => faux.message(faux.toolCall(name, args), { stopReason: "toolUse" });
  const offered = [...new Set([...(context.tools ?? []), ...context.messages.flatMap((m) => m.toolsAdded ?? [])].map((tool) => tool.name))].filter((name) => name !== "submit").sort();
  const asked = /Use (\S+) with (\{.*?\})\./.exec([context.systemPrompt, ...context.messages.map(textOf)].join("\n"));
  const results = context.messages.filter((m) => m.role === "toolResult");
  if (results.some((m) => m.toolName === "submit")) return faux.message("Submitted.");
  if (asked && results.length === 0) return call(asked[1], JSON.parse(asked[2]));
  return call("submit", { answer: `${offered.join(",")} | ${results.length ? textOf(results.at(-1)) : ""}` });
}
