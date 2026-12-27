// faux-wake.mjs priced on output only ($100 a million tokens): the answer that ends its first turn takes the whole output
// its request was allowed, so a run with a small cap falls asleep with its cap spent. Notes each request it is asked.
import wake from "./faux-wake.mjs";
import { noteRequest } from "./faux-requests.mjs";

export const cost = { input: 0, output: 100, cacheRead: 0, cacheWrite: 0 };

export default function reply(context, faux) {
  noteRequest(context);
  return wake(context, faux);
}

export function usage(context, tokens, options) {
  const falling = context.messages.at(-1)?.role === "toolResult";
  return falling ? { ...tokens, output: options?.maxTokens ?? tokens.output } : tokens;
}
