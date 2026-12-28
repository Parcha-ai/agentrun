// One cut of one text a run's rows show, as a value that crosses to a worker: which cut (`how`), the text, and for a
// `calls` read's string how many characters its row has left. Made by the one function here on the server's thread and in
// the row-cut worker (row-cut-worker.ts), so a text cut in either place reads the same.
import { type CutRead, redactedAnswer, redactedCall, redactedRead, withheldRead } from "./key-refusal.js";
import { scrubUrls } from "./timeline/index.js";

export type RowCutAsk =
  /** A row's text (redacted). */
  | { readonly how: "redact"; readonly text: string }
  /** Whether a text is withheld whole (withheldWhole). */
  | { readonly how: "holds"; readonly text: string }
  /** A final answer, whole (redactedAnswer). */
  | { readonly how: "answer"; readonly text: string }
  /** A `calls` read's output, its URLs elided, and a string of its arguments (redactedCall). */
  | { readonly how: "call" | "input"; readonly text: string; readonly shown: number };

/** What `ask` comes to under `values`. */
export const rowCut = (ask: RowCutAsk, values: readonly string[]): string | boolean => rowCutRead(ask, values).made;

/** rowCut, and whether it cut nothing of what it read (key-refusal.ts CutRead). A text read in pieces never says so. */
export function rowCutRead(ask: RowCutAsk, values: readonly string[]): CutRead<string | boolean> {
  switch (ask.how) {
    case "redact": return redactedRead(ask.text, values);
    case "holds": return withheldRead(ask.text, values);
    case "answer": return { made: redactedAnswer(ask.text, values), whole: false };
    case "call": return { made: redactedCall(ask.text, values, ask.shown, scrubUrls), whole: false };
    case "input": return { made: redactedCall(ask.text, values, ask.shown), whole: false };
  }
}
