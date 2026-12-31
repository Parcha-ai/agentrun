// A model for the team tool's tests. A person's message with a line `Calls <json>`, [tool, args] pairs, is answered by
// those calls one after another, then "Done."; any other message by "Awake.". "Hold until <file>." in that message: the
// "Done." waits until the file exists. "Hold second until <file>.": the call after the first does. A line `Tag <word>.` names the run in the log: what each call answered, one JSON
// line in AGENTRUN_TEST_TEAM_LOG. "Say team's text." is answered by the description of its tool team.
import { appendFileSync, existsSync } from "node:fs";
import { personOf, personText } from "./faux-model.mjs";

export default async function reply(context, faux) {
  const people = personOf(context);
  const text = personText(people.at(-1));
  // "Say team's text.": the description of the tool team as this run is offered it.
  if (/^Say team's text\.$/m.test(text)) {
    const offered = [...(context.tools ?? []), ...context.messages.flatMap((m) => (m.role === "system" ? (m.toolsAdded ?? []) : []))];
    return faux.message(offered.findLast((tool) => tool.name === "team").description);
  }
  const calls = JSON.parse(/^Calls (\[.*\])$/m.exec(text)?.[1] ?? "[]");
  if (!calls.length) return faux.message("Awake.");
  const after = context.messages.slice(context.messages.lastIndexOf(people.at(-1)) + 1);
  const results = after.filter((m) => m.role === "toolResult");
  const tag = /^Tag (\S+)\.$/m.exec(personText(people[0]))?.[1];
  if (results.length && process.env.AGENTRUN_TEST_TEAM_LOG) {
    const last = results.at(-1);
    const said = typeof last.content === "string" ? last.content : last.content.map((part) => part.text ?? "").join("");
    appendFileSync(process.env.AGENTRUN_TEST_TEAM_LOG, `${JSON.stringify({ tag, n: results.length, said, error: last.isError === true })}\n`);
  }
  const second = /^Hold second until (\S+)\.$/m.exec(text)?.[1];
  while (results.length === 1 && second && !existsSync(second)) await new Promise((resolve) => setTimeout(resolve, 20));
  if (results.length < calls.length) return faux.message(faux.toolCall(...calls[results.length]), { stopReason: "toolUse" });
  const hold = /^Hold until (\S+)\.$/m.exec(text)?.[1];
  while (hold && !existsSync(hold)) await new Promise((resolve) => setTimeout(resolve, 20));
  return faux.message("Done.");
}
