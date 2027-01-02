// A faux model that does what its last message asks, call by call: `Do: <json>`, a list of [tool, input] pairs, then the
// answer `Done:` with each call's result. Anything else is answered `ok`. `seen`: every context it was asked with, for a
// test that reads the words the model was given (the runner that calls it is in the test's own process).
import { personOf, personText } from "./faux-model.mjs";

export const seen = [];
const textOf = (message) => (typeof message?.content === "string" ? message.content : (message?.content ?? []).map((part) => (part.type === "text" ? part.text : "")).join(""));

export default function reply(context, faux) {
  seen.push(context);
  const person = personOf(context).at(-1);
  // The first line: a message that never reached the model comes with the one sent after it.
  const asked = /^Do: (.*)$/m.exec(personText(person).trim());
  if (!asked) return faux.message("ok");
  // `{"$repeat": [text, times]}` in a step stands for that text so many times, so a long file is asked for in few words.
  const steps = JSON.parse(asked[1], (_key, value) => (value?.$repeat ? value.$repeat[0].repeat(value.$repeat[1]) : value));
  const results = context.messages.slice(context.messages.indexOf(person) + 1).filter((message) => message.role === "toolResult");
  if (results.length < steps.length) return faux.message(faux.toolCall(...steps[results.length]), { stopReason: "toolUse" });
  return faux.message(`Done:\n${results.map(textOf).join("\n---\n")}`);
}
