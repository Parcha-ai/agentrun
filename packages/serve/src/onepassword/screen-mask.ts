// What a pane's CLI and its viewers are shown, cut of the values its commands were granted (pane-secrets.ts `shown`):
// each one is put as `*`s of its own length. The same length keeps a terminal UI's layout, so a cursor the CLI moves
// past the value lands where it would have. The run's journal and its session mirror are cut already (the redactor's
// carry). These masks cut the live views:
//
//   - `byteMask`: a command's output as the pane's tool bridge streams it back to the CLI (pane-bridge.ts), so neither
//     the CLI nor its model gets a value a command prints;
//   - `streamMask`: the bytes a terminal pane's CLI draws (pty-host.ts), before any viewer or the screen kept for the
//     next one to attach gets them.
//
// `bytesHold` says whether a whole file holds a value in a form `byteMask` cuts, so a Codex pane's file read is refused
// for the same forms (codex-secrets.ts).
//
// A stream comes in chunks, which may split a value. A stream mask remembers the head of a value a chunk ended on,
// and masks its rest at the start of the next chunk. A head shorter than MIN_SECRET at a chunk's end is shown, as the
// journal's own cut leaves one (redact.ts FRAGMENT_MIN), and the rest after it is masked. A terminal UI may also
// colour a value, wrap it, or indent its next line. So a stream mask looks for values in the characters a person sees:
// escape sequences, other control characters, line breaks and the spaces that start a line are passed over, never
// masked, and never break a match.
import { base64Needles, MIN_SECRET } from "../redact/secrets.js";

/** The forms a value is looked for in. `raw`: as is and inside a JSON string (each as `encode` gives it), its base64 and
 *  base64url, and the journal's base64 alignments for a value inside a longer blob, each JSON and base64 form with its
 *  slashes escaped (`\/`) too, matched as the text stands. `seen`: each of those as a person sees it (seenForm),
 *  matched in what a person sees of the text, so an encoding a tool wraps (base64 at 76 characters, `xxd -p` at 60) is
 *  found whole. `hex`: lowercase, matched in the text with only ASCII A-F lowered, so byte indexes stay put, both as it
 *  stands and as a person sees it. Every mask here and a whole file's check (bytesHold) look for these. */
type Forms = { raw: string[]; seen: string[]; hex: string[] };

const NO_FORMS: Forms = { raw: [], seen: [], hex: [] };

function formsOf(values: readonly string[], encode: (form: string) => string = (form) => form): Forms {
  const exact = new Set<string>();
  const hex: string[] = [];
  for (const value of values) {
    if (value.length < MIN_SECRET) continue;
    exact.add(encode(value));
    const bytes = Buffer.from(value);
    // A decoded RPC string can itself contain JSON, for example a tool's output. Some JSON writers put a slash as `\/`:
    // each JSON or base64 form with a slash is looked for that way too.
    for (const form of [JSON.stringify(value).slice(1, -1), bytes.toString("base64"), bytes.toString("base64url"), ...base64Needles(bytes)]) {
      exact.add(encode(form));
      if (form.includes("/")) exact.add(encode(form.replaceAll("/", "\\/")));
    }
    hex.push(bytes.toString("hex"));
  }
  const raw = [...exact];
  const seen = [...new Set(raw.map(seenForm))].filter((form) => form.length >= MIN_SECRET);
  return { raw, seen, hex };
}

/** formsOf over `values` as they are at each call, each form as `encode` gives it, built again only when the values'
 *  contents change: a mask is called for every chunk or line, and the values seldom change between two. */
function streamForms(values: () => readonly string[], encode?: (form: string) => string): () => Forms {
  let last: readonly string[] | undefined;
  let forms = NO_FORMS;
  return () => {
    const given = values();
    if (last && given.length === last.length && given.every((value, i) => value === last![i])) return forms;
    last = [...given];
    forms = formsOf(given, encode);
    return forms;
  };
}

const lowerHex = (text: string) => text.replace(/[A-F]/g, (c) => c.toLowerCase());

/** Where a stream's scan is between chunks: in an escape sequence or not, and just past a line break. */
type Scan = { mode: "text" | "esc" | "esc1" | "csi" | "osc" | "oscEsc"; afterBreak: boolean };

/** The characters of `chunk` a person sees, and the index of each in it (none kept with `keepAt` false). */
function visible(chunk: string, scan: Scan, keepAt = true): { text: string; at: number[] } {
  let text = "";
  const at: number[] = [];
  for (let i = 0; i < chunk.length; i++) {
    const c = chunk[i]!;
    switch (scan.mode) {
      case "esc":
        scan.mode = c === "[" ? "csi" : c === "]" ? "osc" : "()*+#%".includes(c) ? "esc1" : "text";
        continue;
      case "esc1":
      case "oscEsc":
        scan.mode = "text";
        continue;
      case "csi":
        if (c >= "@" && c <= "~") scan.mode = "text";
        continue;
      case "osc":
        if (c === "\x07") scan.mode = "text";
        else if (c === "\x1b") scan.mode = "oscEsc";
        continue;
      case "text":
        break;
    }
    if (c === "\x1b") scan.mode = "esc";
    else if (c === "\r" || c === "\n") scan.afterBreak = true;
    else if (c < " " || c === "\x7f" || (scan.afterBreak && c === " ")) continue;
    else {
      scan.afterBreak = false;
      text += c;
      if (keepAt) at.push(i);
    }
  }
  return { text, at };
}

/** `text` with each index in `marks` (of its characters, not code points) put as `*`. A line break or other control
 *  character inside a value is never put as `*`: a value of many lines keeps its lines. */
function put(text: string, marks: ReadonlySet<number>): string {
  if (!marks.size) return text;
  let out = "";
  for (let i = 0; i < text.length; i++) out += marks.has(i) && text[i]! >= " " && text[i] !== "\x7f" ? "*" : text[i];
  return out;
}

/** The indexes of `text` each whole occurrence of each of `forms` covers. */
function wholes(text: string, forms: readonly string[], marks: Set<number>, at: (i: number) => number = (i) => i): void {
  for (const form of forms) {
    for (let from = text.indexOf(form); from !== -1; from = text.indexOf(form, from + 1)) for (let i = from; i < from + form.length; i++) marks.add(at(i));
  }
}

/** A form as a stream mask looks for it: what a person sees of it, so a value of many lines (a private key) is found
 *  as its output is, past its own line breaks and the spaces that start its lines. */
const seenForm = (form: string) => visible(form, { mode: "text", afterBreak: false }, false).text;

/** Where a value a chunk ended in stands: its form, and how much of it came. */
type Open = { form: string; at: number };

/** A matcher over a stream's chunks, as one projection of them gives them: each chunk's indexes that are part of a value,
 *  a value split across chunks too. It keeps every way the last chunk could have ended part way into a value, not only
 *  the longest: a shorter one may be the one the next chunk completes. */
function matcher(): (text: string, forms: readonly string[]) => Set<number> {
  let open: Open[] = [];
  return (text, forms) => {
    const marks = new Set<number>();
    if (!text) return marks;
    const next = new Map<string, Open>();
    const keep = (one: Open) => next.set(`${one.at}\u0000${one.form}`, one);
    // The rest of a value the last chunk ended in, where this one goes on with it.
    for (const { form, at } of open) {
      const rest = form.slice(at);
      if (text.startsWith(rest)) for (let i = 0; i < rest.length; i++) marks.add(i);
      else if (rest.startsWith(text)) {
        for (let i = 0; i < text.length; i++) marks.add(i);
        keep({ form, at: at + text.length });
      }
    }
    wholes(text, forms, marks);
    // Each way this chunk ends part way into a value, remembered; its longest head masked from MIN_SECRET characters on.
    for (const form of forms) {
      let longest = 0;
      for (let n = Math.min(form.length - 1, text.length); n >= 1; n--) {
        if (!text.endsWith(form.slice(0, n))) continue;
        keep({ form, at: n });
        longest ||= n;
      }
      if (longest >= MIN_SECRET) for (let i = text.length - longest; i < text.length; i++) marks.add(i);
    }
    open = [...next.values()];
    return marks;
  };
}

function formMatcher() {
  const exact = matcher();
  const hex = matcher();
  return (text: string, forms: readonly string[], hexForms: readonly string[]) => {
    const marks = exact(text, forms);
    for (const i of hex(lowerHex(text), hexForms)) marks.add(i);
    return marks;
  };
}

/** A stream mask over the forms `forms` gives: one per stream, chunk by chunk. Each chunk is matched twice: as a
 *  person sees it (a value a terminal UI coloured, wrapped or indented), and as it is (a value inside an escape
 *  sequence's payload, a link's URL, which a person does not see but the bytes still carry). */
function chunks(forms: () => Forms): (chunk: string) => string {
  const scan: Scan = { mode: "text", afterBreak: false };
  let seenMatch = formMatcher();
  let rawMatch = formMatcher();
  return (chunk) => {
    const { raw, seen, hex } = forms();
    const { text, at } = visible(chunk, scan);
    if (!raw.length) {
      seenMatch = formMatcher();
      rawMatch = formMatcher();
      return chunk;
    }
    const marks = rawMatch(chunk, raw, hex);
    for (const i of seenMatch(text, seen, hex)) marks.add(at[i]!);
    return put(chunk, marks);
  };
}

/** A terminal's output, as text, chunk by chunk. One per terminal. */
export function streamMask(values: () => readonly string[]): (chunk: string) => string {
  return chunks(streamForms(values));
}

/** A form's UTF-8 bytes, one latin1 character each: latin1 is one character per byte, both ways, so no byte is lost or
 *  changed. */
const asBytes = (form: string) => Buffer.from(form, "utf8").toString("latin1");

/** A command's output, as bytes, chunk by chunk: a value's UTF-8 bytes are each put as `*`. Bytes that are not text
 *  pass as they are. One per command. */
export function byteMask(values: () => readonly string[]): (chunk: Buffer) => Buffer {
  const mask = chunks(streamForms(values, asBytes));
  return (chunk) => {
    const text = chunk.toString("latin1");
    const out = mask(text);
    return out === text ? chunk : Buffer.from(out, "latin1");
  };
}

/** Whether `bytes`, read whole, hold a value in any form byteMask cuts from a command's output: the same forms
 *  (formsOf), as the bytes stand and as a person sees them. */
export function bytesHold(values: readonly string[], bytes: Buffer): boolean {
  const { raw, seen, hex } = formsOf(values, asBytes);
  if (!raw.length) return false;
  const text = bytes.toString("latin1");
  const lower = lowerHex(text);
  if (raw.some((form) => text.includes(form)) || hex.some((form) => lower.includes(form))) return true;
  const shown = visible(text, { mode: "text", afterBreak: false }, false).text;
  const shownLower = lowerHex(shown);
  return seen.some((form) => shown.includes(form)) || hex.some((form) => shownLower.includes(form));
}
