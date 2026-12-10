// faux-wrapup.mjs's model, priced the same, whose answer once its context holds the spend cap's wrap-up note is nothing: no
// text and no call (a turn the cap's wrap-up ended with no answer).
import base, { cost } from "./faux-wrapup.mjs";
export { cost };
const textOf = (message) => (typeof message?.content === "string" ? message.content : (message?.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join(""));
export default function reply(context, faux) {
  if (context.messages.some((message) => textOf(message).includes("run's budget"))) return faux.message("");
  return base(context, faux);
}
