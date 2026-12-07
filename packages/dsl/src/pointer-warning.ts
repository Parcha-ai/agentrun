// A warning about one part of a workflow, as text: its code, the JSON Pointer of what it is about, and its words. The
// validator writes one when it checks references against keys it derived from the input schema (a finding that would be
// an error with the input given), and a reader (the console's canvas, say) reads the pointer back to draw the warning on
// its node. Both sides use this pair, so the format has one definition. This module imports nothing: a reader takes it
// without the validator.

/** A warning's parts: the validation code, the JSON Pointer (RFC 6901) of what it is about ("" for the document), and
 *  the message. */
export type PointerWarning = { code: string; pointer: string; message: string };

/** `<code> at <pointer>: <message>`, or `<code>: <message>` for the pointer "". A route branch's name may hold ": ", and
 *  so may a pointer through it: in the text, the pointer's ":" is written `%3A` and its "%" `%25` (as a URI fragment
 *  writes them), so the first ":" after " at " ends the pointer. A pointer with neither reads as it is. */
export function formatPointerWarning(code: string, pointer: string, message: string): string {
  return `${code}${pointer ? ` at ${pointer.replace(/[%:]/g, (c) => (c === "%" ? "%25" : "%3A"))}` : ""}: ${message}`;
}

const POINTER_WARNING = /^([A-Z][A-Z0-9_]*)(?: at ([^:]+))?: ([\s\S]*)$/;

/** The parts of a text `formatPointerWarning` wrote, its pointer as written in the workflow, or null for any other text
 *  (or a value that is not a string). */
export function parsePointerWarning(text: unknown): PointerWarning | null {
  if (typeof text !== "string") return null;
  const parts = POINTER_WARNING.exec(text);
  if (!parts) return null;
  return { code: parts[1], pointer: (parts[2] ?? "").replace(/%(25|3A)/g, (_, hex: string) => (hex === "25" ? "%" : ":")), message: parts[3] };
}
