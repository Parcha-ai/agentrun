// A model that asks "Where?" first. Told "Ask again once <file> exists.", it works until the file exists, then asks "Why?".
// Anything else it says back.
import { existsSync } from "node:fs";

const textOf = (message) => (typeof message?.content === "string" ? message.content : (message?.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join(""));
const ask = (faux, question) => faux.message(faux.toolCall("ask_person", { questions: [{ question }] }), { stopReason: "toolUse" });

export default async function reply(context, faux) {
  const users = context.messages.filter((m) => m.role === "user");
  if (users.length === 1) return ask(faux, "Where?");
  const hold = /Ask again once (\S+) exists\./.exec(textOf(users.at(-1)))?.[1];
  if (!hold) return faux.message(textOf(users.at(-1)));
  while (!existsSync(hold) && !faux.signal?.aborted) await new Promise((resolve) => setTimeout(resolve, 20));
  return ask(faux, "Why?");
}
