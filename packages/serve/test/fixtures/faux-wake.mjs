// A model that makes a list of tool calls in its first turn, one after another, then answers "Asleep."; every later turn
// it answers "Awake.". The list is a line `Calls <json>`, [tool, args] pairs. The default export is pi's faux model,
// which reads it in the first message; `script`, the faux harness's (faux-table.mjs), in the agent's instructions. "Hold until <file>." after the list: its
// first answer waits until the file exists; "Hold awake until <file>.": every later one does. Notes each request it is asked.
import { existsSync } from "node:fs";
import { noteRequest } from "./faux-requests.mjs";

const plan = (text) => ({ calls: JSON.parse(/^Calls (\[.*\])$/m.exec(text)?.[1] ?? "[]"), hold: /^Hold until (\S+)\.$/m.exec(text)?.[1], awake: /^Hold awake until (\S+)\.$/m.exec(text)?.[1] });
const textOf = (message) => (typeof message?.content === "string" ? message.content : (message?.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join(""));

export default async function reply(context, faux) {
  noteRequest(context);
  const { calls, hold, awake } = plan(textOf(context.messages.find((m) => m.role === "user")));
  const users = context.messages.filter((m) => m.role === "user").length;
  const results = context.messages.filter((m) => m.role === "toolResult").length;
  const until = users > 1 ? awake : results < calls.length ? undefined : hold;
  while (until && !existsSync(until)) await new Promise((resolve) => setTimeout(resolve, 20));
  if (users > 1) return faux.message("Awake.");
  if (results < calls.length) return faux.message(faux.toolCall(...calls[results]), { stopReason: "toolUse" });
  return faux.message("Asleep.");
}

export function script(spec) {
  const { calls } = plan(spec.system.join("\n"));
  return [...calls.map(([call, args]) => ({ call, args, usd: 0.001 })), { say: "Asleep.", usd: 0.001 }, { say: "Awake.", usd: 0.001 }];
}
