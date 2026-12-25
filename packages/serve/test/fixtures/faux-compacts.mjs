// A faux model on a window the test sets (`sized`), which works in long steps: a request that is not a summary's answers
// with a call whose argument is about `step` tokens long, `steps` times a turn, then in words. `seen` keeps each request:
// whether it is a summary's, the tokens it came with (as pi counts them), and whether it carries a summary made before.
// `held(n)`: awaited before the n-th summary's answer.
export let contextWindow;
export let maxTokens;
export let cost;
let step, steps, turn, held;
export const seen = [];
export function sized(given) {
  ({ contextWindow, maxTokens, cost, step, steps, held } = given);
  seen.length = 0;
  turn = 0;
}
export function usage(_context, usage, options) {
  Object.assign(seen.at(-1), { tokens: usage.input + usage.cacheRead + usage.cacheWrite, most: options?.maxTokens });
  return usage;
}
export default async function reply(context, faux) {
  const said = JSON.stringify(context.messages);
  const summary = said.includes("<conversation>");
  seen.push({ summary, told: said.includes("THE SUMMARY") });
  if (summary) await held?.(seen.filter((request) => request.summary).length);
  if (summary) return faux.message(`THE SUMMARY ${"kept fact ".repeat(200)}`);
  if (context.messages.at(-1).role === "user") turn = 0;
  if (turn++ < steps) return faux.message([faux.toolCall("take_note", { text: "note ".repeat(Math.floor((step * 4) / 5)) })], { stopReason: "toolUse" });
  return faux.message("Done.");
}
