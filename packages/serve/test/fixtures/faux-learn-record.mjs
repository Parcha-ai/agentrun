// faux-learn.mjs, recording what each request was sent: when the instructions hold a line `Record: <JSON string>` (a
// file's path), every request's messages are appended to that file as one JSON line, before it is answered as
// faux-learn.mjs answers it. A test reads the file to see every prompt a run and its learning turns were sent.
import { appendFileSync } from "node:fs";
import reply, { script } from "./faux-learn.mjs";

const textOf = (value) => (typeof value === "string" ? value : Array.isArray(value) ? value.map((part) => (typeof part?.text === "string" ? part.text : "")).join("") : "");
const systemOf = (context) => [context.systemPrompt, ...context.messages.filter((m) => m.role === "system").flatMap((m) => [textOf(m.content), ...Object.values(m.sections ?? {}).map(textOf)])].filter(Boolean).join("\n");

export default function recorded(context, faux) {
  const file = /^Record: (".*")$/m.exec(systemOf(context))?.[1];
  if (file) appendFileSync(JSON.parse(file), `${JSON.stringify({ system: context.systemPrompt ?? "", messages: context.messages })}\n`);
  return reply(context, faux);
}

export { script };
