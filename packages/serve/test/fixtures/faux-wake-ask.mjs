// A model that makes a list of tool calls in each of its turns, one after another, then answers "Turn <n> over.". The list
// is a line `Turns <json>`, a list of [tool, args] pairs for each turn, in the run's first message (pi's faux model, the
// default export) and in the agent's instructions (`script`, the faux harness's: faux-table.mjs).
import { appendFileSync } from "node:fs";
import { personOf, personText } from "./faux-model.mjs";

const plan = (text) => JSON.parse(/^Turns (\[.*\])$/m.exec(text)?.[1] ?? "[]");
const over = (n) => `Turn ${n} over.`;

export default async function reply(context, faux) {
  const people = personOf(context);
  const calls = plan(personText(people[0]))[people.length - 1] ?? [];
  const made = context.messages.slice(context.messages.lastIndexOf(people.at(-1))).filter((one) => one.role === "toolResult").length;
  if (made < calls.length) return faux.message(faux.toolCall(...calls[made]), { stopReason: "toolUse" });
  // Record the actual answer Pi receives for the last call of this turn.
  const file = process.env.AGENTRUN_TEST_FAUX_HARNESS_OPENED;
  const result = context.messages.findLast((one) => one.role === "toolResult");
  if (file && made && result.toolName === "wake") {
    const text = result.content.filter((part) => part.type === "text").map((part) => part.text).join("");
    appendFileSync(file, JSON.stringify({ answer: { tool: result.toolName, text } }) + "\n");
  }
  return faux.message(over(people.length));
}

export function script(spec) {
  const file = process.env.AGENTRUN_TEST_FAUX_HARNESS_OPENED;
  if (file) appendFileSync(file, JSON.stringify({ tools: spec.tools.map((tool) => tool.name) }) + "\n");
  const turns = plan(spec.system.join("\n"));
  const last = (n) => [{ say: over(n), usd: 0.001 }, { end: true, usd: 0.001 }];
  // A question that holds the run is its turn's last step: nothing is said after it.
  const steps = (calls, n) => [...calls.map(([call, args]) => ({ call, args, usd: 0.001 })), ...(calls.at(-1)?.[2] === "holds" ? [] : last(n))];
  return [...turns.flatMap((calls, at) => steps(calls, at + 1)), ...[1, 2, 3].flatMap((more) => last(turns.length + more))];
}
