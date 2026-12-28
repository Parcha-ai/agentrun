// A model that does what its message asks ("Write <text>.", "Read it.": its tools given to it or not) and then says, as one line of JSON, what it was
// told this turn: the version in its instructions, whether they say the agent was changed, its tools, and how many
// messages of its person it has before it. pi's faux model is the default export, the faux harness's `script` the other.
import { personOf, personText } from "./faux-model.mjs";

const NOTES = "notes.md";
const told = (system, tools) => ({ version: /Version (\w+)/.exec(system)?.[1] ?? null, changed: system.includes("Your agent was changed"), tools: tools.map(({ name }) => name).filter((name) => ["write", "read", "web_fetch", "wake"].includes(name)).sort() });
const callOf = (text) => {
  const write = /^Write (\w+)\./.exec(text)?.[1];
  return write ? ["write", { path: NOTES, content: write }] : text.startsWith("Read it.") ? ["read", { path: NOTES }] : undefined;
};

export default function reply(context, faux) {
  const people = personOf(context), last = people.at(-1);
  const results = context.messages.slice(context.messages.lastIndexOf(last)).filter((one) => one.role === "toolResult");
  const call = callOf(personText(last));
  if (call && !results.length) return faux.message(faux.toolCall(...call), { stopReason: "toolUse" });
  const system = [context.systemPrompt ?? "", ...context.messages.filter((m) => m.role === "system").map((m) => JSON.stringify(m.content ?? ""))].join("\n");
  // Its tools as pi says them: given with the context, then taken away and added by its system messages, in order.
  const given = new Map((context.tools ?? []).map((tool) => [tool.name, tool]));
  for (const m of context.messages.filter((one) => one.role === "system")) {
    for (const { name } of m.toolsRemoved ?? []) given.delete(name);
    for (const tool of m.toolsAdded ?? []) given.set(tool.name, tool);
  }
  const tools = [...given.values()];
  return faux.message(JSON.stringify({ ...told(system, tools), heard: people.length, read: results.map((one) => one.content?.map((part) => part.text ?? "").join("")).join("") }));
}

export function script(spec) {
  const say = { say: JSON.stringify({ ...told(spec.system.join("\n"), spec.tools), conversation: spec.conversation ?? null, each: spec.systemEachClaim === true }), usd: 0.001 };
  return Array.from({ length: 8 }, () => [say, { end: true, usd: 0.001 }]).flat();
}
