// A model that answers every turn "Done."; one whose message ends with "Hold until <file>." waits until the file exists.
import { existsSync } from "node:fs";

const textOf = (message) => (typeof message?.content === "string" ? message.content : (message?.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join(""));

export default async function reply(context, faux) {
  const hold = /Hold until (\S+)\.\s*$/.exec(textOf(context.messages.findLast((m) => m.role === "user")))?.[1];
  while (hold && !existsSync(hold)) await new Promise((resolve) => setTimeout(resolve, 20));
  return faux.message("Done.");
}
