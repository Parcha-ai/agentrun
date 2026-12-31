// The cuts of held-files.ts, which hands them on, without what sends or stores a file: the worker (held-cut-worker.ts) makes
// them, and a big file's check loads this in a process of its own (checks-apart.ts), so nothing here may load a computer's
// provider, the models or the store.
import { bytesHold, fileReadBudget, HeldLeft, type Redact, requestCut } from "../runner/redact.js";

/** What a write of a file that is not UTF-8 text and holds a held value is refused in, after REFUSED_FILE. */
export const HELD_BINARY_WORDS = "is not UTF-8 text and holds a value the runner keeps secret, so it was not written to the run's folder";
/** What a write of text that holds a held value no cut in place covers is refused in, after REFUSED_FILE. */
export const HELD_LEFT_WORDS = "holds a value the runner keeps secret in a form that can't be cut where it stands, so it was not written to the run's folder";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** `data` as text when it is UTF-8 with no NUL, else undefined. */
function textOf(data: Uint8Array): string | undefined {
  if (data.includes(0)) return undefined;
  try {
    return utf8.decode(data);
  } catch {
    return undefined;
  }
}

/** The cuts of one redactor for what a run writes: `path` when a path holds a held value, `data` for what is written. */
export function heldCuts(redact: Redact) {
  const text = requestCut(redact, { keep: false, left: "throw", readBudget: fileReadBudget });
  const bytes = bytesHold(redact);
  const none = (): boolean => redact.heldValues?.().length === 0;
  /** `cut(of)`, or undefined when it holds a value no cut in place covers. */
  const cutOr = (cut: (of: string) => string, of: string): string | undefined => {
    try {
      return cut(of);
    } catch (error) {
      if (error instanceof HeldLeft) return undefined;
      throw error;
    }
  };
  return {
    /** True when bytes read one to a character hold a held value (bytesHold). */
    holds: (latin1: string): boolean => !none() && bytes(latin1),
    /** True when `path` holds a held value. */
    path: (path: string): boolean => !none() && cutOr(text, path) !== path,
    /** `data` cut, or the words it is refused in. */
    data: (data: Uint8Array | string): { readonly data: Uint8Array | string } | { readonly refused: string } => {
      if (none()) return { data };
      const left = { refused: HELD_LEFT_WORDS };
      if (typeof data === "string") {
        const cut = cutOr(text, data);
        return cut === undefined ? left : { data: cut };
      }
      const asText = textOf(data);
      if (asText !== undefined) {
        const cut = cutOr(text, asText);
        return cut === undefined ? left : { data: cut === asText ? data : Buffer.from(cut, "utf8") };
      }
      const latin1 = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("latin1");
      return bytes(latin1) ? { refused: HELD_BINARY_WORDS } : { data };
    },
  };
}
