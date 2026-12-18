// Submit only what the model can extract from the tool result.
export default function reply(context, faux) {
  const tools = [...(context.tools ?? []), ...context.messages.flatMap((m) => m.toolsAdded ?? [])];
  const result = context.messages.find((m) => m.role === "toolResult");
  const call = (name, args) => faux.message(faux.toolCall(name, args), { stopReason: "toolUse" });
  if (!tools.some((t) => t.name === "read")) return call("submit", { answer: "not offered" });
  if (!result) return call("read", { path: "inputs/notes.txt" });
  const text = result.content.map((block) => block.text).join("");
  return call("submit", { answer: text.match(/Code: (\w+)/)?.[1] ?? "missing" });
}
