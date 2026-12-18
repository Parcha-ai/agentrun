// The person scrubber checked once at a server's start: secretlint loaded and a fixed synthetic text counted. A scrubber
// that can't count withholds every run whose person words it can't count (person-text.ts saidOf, run-cut.ts
// runCutValues), which would otherwise show only as runs withheld one by one. The start says it in one line instead:
// `scrubber_check ok=true`, or at error level what failed (scrubFailure's words, never a text's). The check never holds
// the start: it runs after it.
import { randomBytes } from "node:crypto";
import { logLine } from "./print.js";
import { scrub, scrubFailure } from "./secret-cut.js";

/** The start line's event. */
export const SCRUBBER_CHECK = "scrubber_check";

/** The check's line: the scrubber counts a synthetic key (made fresh, never a real one) in a short text, or the line says
 *  what failed. `count`: the scrubber's count mode (a test hands its own). */
export async function scrubberCheckLine(count: (text: string) => Promise<{ readonly cuts: readonly unknown[] }> = (text) => scrub(text, { mode: "count" })): Promise<string> {
  const started = performance.now();
  const ms = () => Math.round(performance.now() - started);
  try {
    const { cuts } = await count(`the scrubber's start check: STRIPE_KEY=sk_live_${randomBytes(12).toString("hex")} and nothing else`);
    if (cuts.length > 0) return logLine(SCRUBBER_CHECK, { ok: "true", ms: ms() });
    return logLine(SCRUBBER_CHECK, { level: "error", ok: "false", ms: ms(), why: "it found no key in a text that holds one", line: SCRUBBER_DOWN });
  } catch (error) {
    return logLine(SCRUBBER_CHECK, { level: "error", ok: "false", ms: ms(), why: scrubFailure(error), line: SCRUBBER_DOWN });
  }
}
const SCRUBBER_DOWN = "the person scrubber can't count a person's words on this server, so each run whose words it can't count is withheld until it can";
