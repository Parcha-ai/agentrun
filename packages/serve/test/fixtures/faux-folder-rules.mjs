// A faux model that answers with what it was given: its system text, and the names of the tools it was offered.
const textOf = (value) => (typeof value === "string" ? value : Array.isArray(value) ? value.map((part) => (typeof part?.text === "string" ? part.text : "")).join("") : "");

export default function reply(context, faux) {
  const system = [context.systemPrompt ?? "", ...context.messages.filter((m) => m.role === "system").flatMap((m) => [textOf(m.content), ...Object.values(m.sections ?? {}).map(textOf)])].join("\n");
  return faux.message(JSON.stringify({ system, tools: (context.tools ?? []).map((tool) => tool.name).sort() }));
}
