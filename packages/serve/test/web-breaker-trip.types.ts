// Typechecked with the serve package (tsconfig.test.json), never run: a Breaker is tripped by a limit (trip) and says
// web_search's words for a call it holds (heldWords). Each @ts-expect-error line must fail to typecheck; one that passes
// fails the check.
import type { Breaker, SearchOptions } from "@parcha/agentrun-web";
import { searchBreaker } from "@parcha/agentrun-web";

const made = searchBreaker();
made.trip({ kind: "quota" });
made.trip({ kind: "rate", retryAfter: 30 }, { class: "quota", code: "HTTP_402", message: "spent", covers: "key" });
export const words: string | undefined = made.heldWords();
export const own: SearchOptions["breakers"] = () => ({ ...made, trip: (limit, failure) => made.trip(limit, failure) });

// @ts-expect-error held() is the reader's: a breaker says heldWords()
export const old = made.held();
// @ts-expect-error a breaker a caller makes needs trip
export const noTrip: Breaker = { read: made.read, heldWords: made.heldWords, off: made.off, left: made.left, holding: made.holding };
