// One cut of one text a run's rows show, as a value that crosses to a worker: which cut (`how`), the text, and for a
// `calls` read's string how many characters its row has left. Made by the one function here on the server's thread and in
// the row-cut worker (row-cut-worker.ts), so a text cut in either place reads the same.
import { type CutRead, redactedAnswer, redactedCall, redactedRead, withheldRead } from "./key-refusal.js";
import { scrubUrls } from "./timeline/index.js";
import { webHeld } from "./timeline/web-calls.js";

export type RowCutAsk =
  /** A row's text (redacted). */
  | { readonly how: "redact"; readonly text: string }
  /** Whether a text is withheld whole (withheldWhole). */
  | { readonly how: "holds"; readonly text: string }
  /** Whether a web call's output is withheld whole (web-calls.ts webHeld, each of its views read by withheldWhole). */
  | { readonly how: "web"; readonly tool: string; readonly text: string }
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
    case "web": return webRead(ask.tool, ask.text, values);
    case "answer": return { made: redactedAnswer(ask.text, values), whole: false };
    case "call": return { made: redactedCall(ask.text, values, ask.shown, scrubUrls), whole: false };
    case "input": return { made: redactedCall(ask.text, values, ask.shown), whole: false };
  }
}

/** Whether `ask` is answered yes or no (withheld whole, or not), not by a text. */
export const askedWhether = (ask: RowCutAsk): boolean => ask.how === "holds" || ask.how === "web";

/** How many times over a web call's output is read at most: as it came, then its strings with and without their names,
 *  each in two orders (web-calls.ts webHeld). */
const WEB_VIEWS = 5;
/** The characters a cut of `ask` reads at most, which its cost follows. */
export const readChars = (ask: RowCutAsk): number => (ask.how === "web" ? WEB_VIEWS : 1) * ask.text.length;

/** webHeld of a call of `tool`'s output, and whether nothing is cut of any view it read: a value split over two of its
 *  strings stands in a joined view alone, so the output is uncut only where every view is. */
function webRead(tool: string, text: string, values: readonly string[]): CutRead<boolean> {
  let whole = true;
  const made = webHeld(tool, text, (view) => {
    const read = withheldRead(view, values);
    whole &&= read.whole;
    return read.made;
  });
  return { made, whole };
}
