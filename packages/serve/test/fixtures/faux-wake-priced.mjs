// faux-wake.mjs priced on output only ($100 a million tokens): the answer that ends its first turn takes the whole output
// its request was allowed, so a run with a small cap falls asleep with its cap spent.
// Any other answer, a call's among them, is 10 tokens. With a line "Awake at length." in its
// first message, so does each answer it gives awake.
import { personOf } from "./faux-model.mjs";

export { default } from "./faux-wake.mjs";

export const cost = { input: 0, output: 100, cacheRead: 0, cacheWrite: 0 };

const textOf = (message) => (typeof message?.content === "string" ? message.content : (message?.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join(""));

export function usage(context, tokens, options) {
  const users = personOf(context);
  const falling = context.messages.at(-1)?.role === "toolResult";
  const long = falling || (users.length > 1 && /^Awake at length\.$/m.test(textOf(users[0])));
  return { ...tokens, output: long ? (options?.maxTokens ?? tokens.output) : 10 };
}
