// faux-wake-ask.mjs priced on output only ($100 per million tokens), so a request needs room under the run's cap. With
// $FAUX_HOLD set, its first request writes <hold>.waiting, then waits until <hold> exists: a test acts while it is out.
import { existsSync, writeFileSync } from "node:fs";
import reply from "./faux-wake-ask.mjs";

export const cost = { input: 0, output: 100, cacheRead: 0, cacheWrite: 0 };
export default async function priced(context, faux) {
  const hold = process.env.FAUX_HOLD;
  if (hold && !existsSync(hold)) {
    writeFileSync(`${hold}.waiting`, "");
    while (!existsSync(hold) && !faux.signal?.aborted) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return reply(context, faux);
}
