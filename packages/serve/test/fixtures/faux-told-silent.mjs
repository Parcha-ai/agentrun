// faux-wrapup.mjs's model, priced the same, whose turn once its context holds the spend cap's wrap-up note ends with
// nothing. Asked again for its answer, it gives one, or nothing when the person's words are "mute"; "until refused", it
// writes on past the note until a call is refused. Words that name a file
// ("once <file> exists") hold the empty turn until it is there, saying so in <file>.waits.
import { access, writeFile } from "node:fs/promises";
import base, { cost, PAGE } from "./faux-wrapup.mjs";
export { cost };
const textOf = (message) => (typeof message?.content === "string" ? message.content : (message?.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join(""));
const there = (file) => access(file).then(() => true, () => false);
export default async function reply(context, faux) {
  const texts = context.messages.filter((message) => message.role === "user").map(textOf);
  if (texts.some((text) => text.includes("Your last turn ended without an answer"))) return faux.message(texts[0].includes("mute") ? "" : "The pages are written.");
  if (!context.messages.some((message) => textOf(message).includes("run's budget"))) return base(context, faux);
  if (texts[0].includes("until refused") && !context.messages.some((message) => textOf(message).includes("Budget nearly spent"))) return faux.message(faux.toolCall("write", { path: `late-${context.messages.length}.md`, content: PAGE }), { stopReason: "toolUse" });
  const file = /once (\S+) exists/.exec(texts[0])?.[1];
  if (file) await writeFile(`${file}.waits`, "");
  while (file && !(await there(file))) {
    if (faux.signal?.aborted) return faux.message("", { stopReason: "aborted" });
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return faux.message("");
}
