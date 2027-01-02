// A model that answers every turn "Done.". One whose newest message holds a line ending "Hold until <file>." marks
// <file>.asked as it is asked, and answers once the file exists or the turn is stopped.
import { existsSync, writeFileSync } from "node:fs";

const textOf = (message) => (typeof message?.content === "string" ? message.content : (message?.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join(""));

export default async function reply(context, faux) {
  const hold = /Hold until (\S+)\.\n/.exec(textOf(context.messages.findLast((m) => m.role === "user")))?.[1];
  if (!hold) return faux.message("Done.");
  writeFileSync(`${hold}.asked`, "");
  while (!existsSync(hold) && !faux.signal?.aborted) await new Promise((resolve) => setTimeout(resolve, 20));
  return faux.message("Done.", faux.signal?.aborted ? { stopReason: "aborted" } : {});
}
