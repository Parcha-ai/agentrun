// What a pane's CLI and its viewers are shown, cut of the values its commands were granted (pane-secrets.ts `shown`):
// each one is put as `*`s of its own length. The same length keeps a terminal UI's layout, so a cursor the CLI moves
// past the value lands where it would have. The run's journal and its session mirror are cut already (the redactor's
// carry). These masks cut the live views:
//
//   - `byteMask`: a command's output as the pane's tool bridge streams it back to the CLI (pane-bridge.ts), so neither
//     the CLI nor its model gets a value a command prints;
//   - `streamMask`: the bytes a terminal pane's CLI draws (pty-host.ts), before any viewer or the screen kept for the
//     next one to attach gets them;
//   - `lineMask`: pi's RPC lines, from which a person's pi draws its screen (pi-attach.ts).
//
// A stream comes in chunks, which may split a value. A stream mask remembers the head of a value a chunk ended on,
// and masks its rest at the start of the next chunk. A head shorter than MIN_SECRET at a chunk's end is shown, as the
// journal's own cut leaves one (redact.ts FRAGMENT_MIN), and the rest after it is masked. A terminal UI may also
// colour a value, wrap it, or indent its next line. So a stream mask looks for values in the characters a person sees:
// escape sequences, other control characters, line breaks and the spaces that start a line are passed over, never
// masked, and never break a match.
import { MIN_SECRET } from "../learn/secrets.js";

/** The forms a value is written in, each as `encode` gives it: as is, and inside a JSON string. */
const formsOf = (values: readonly string[], encode: (form: string) => string): string[] =>
  [...new Set(values.filter((value) => value.length >= MIN_SECRET).flatMap((value) => [value, JSON.stringify(value).slice(1, -1)]))].map(encode);

/** Where a stream's scan is between chunks: in an escape sequence or not, and just past a line break. */
type Scan = { mode: "text" | "esc" | "esc1" | "csi" | "osc" | "oscEsc"; afterBreak: boolean };

/** The characters of `chunk` a person sees, and the index of each in it. */
function visible(chunk: string, scan: Scan): { text: string; at: number[] } {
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
      at.push(i);
    }
  }
  return { text, at };
}

/** `text` with each index in `marks` (of its characters, not code points) put as `*`. */
function put(text: string, marks: ReadonlySet<number>): string {
  if (!marks.size) return text;
  let out = "";
  for (let i = 0; i < text.length; i++) out += marks.has(i) ? "*" : text[i];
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
const seenForm = (form: string) => visible(form, { mode: "text", afterBreak: false }).text;

/** A stream mask over text of `encode`'s alphabet: one per stream, chunk by chunk. */
function chunks(values: () => readonly string[], encode: (form: string) => string): (chunk: string) => string {
  const scan: Scan = { mode: "text", afterBreak: false };
  /** The values the last chunk ended part way into: each form, and how much of it came. */
  let open: { form: string; at: number }[] = [];
  return (chunk) => {
    const forms = [...new Set(formsOf(values(), encode).map(seenForm))].filter((form) => form.length >= MIN_SECRET);
    const seen = visible(chunk, scan);
    if (!forms.length) {
      open = [];
      return chunk;
    }
    const { text, at } = seen;
    if (!text) return chunk;
    const marks = new Set<number>();
    const next: { form: string; at: number }[] = [];
    // The rest of a value the last chunk ended in, where this one goes on with it.
    for (const { form, at: came } of open) {
      const rest = form.slice(came);
      if (text.startsWith(rest)) for (let i = 0; i < rest.length; i++) marks.add(at[i]!);
      else if (rest.startsWith(text)) {
        for (const i of at) marks.add(i);
        next.push({ form, at: came + text.length });
      }
    }
    wholes(text, forms, marks, (i) => at[i]!);
    // A value this chunk ends part way into: its head masked from MIN_SECRET characters on, and remembered either way.
    for (const form of forms) {
      for (let n = Math.min(form.length - 1, text.length); n >= 1; n--) {
        if (!text.endsWith(form.slice(0, n))) continue;
        if (n >= MIN_SECRET) for (let i = text.length - n; i < text.length; i++) marks.add(at[i]!);
        next.push({ form, at: n });
        break;
      }
    }
    open = next;
    return put(chunk, marks);
  };
}

/** A terminal's output, as text, chunk by chunk. One per terminal. */
export function streamMask(values: () => readonly string[]): (chunk: string) => string {
  return chunks(values, (form) => form);
}

/** A command's output, as bytes, chunk by chunk: a value's UTF-8 bytes are each put as `*`. Bytes that are not text
 *  pass as they are. One per command. */
export function byteMask(values: () => readonly string[]): (chunk: Buffer) => Buffer {
  // latin1 is one character per byte, both ways: no byte is lost or changed.
  const mask = chunks(values, (form) => Buffer.from(form, "utf8").toString("latin1"));
  return (chunk) => {
    const text = chunk.toString("latin1");
    const out = mask(text);
    return out === text ? chunk : Buffer.from(out, "latin1");
  };
}

/** A whole line with each value in it masked: pi's RPC lines, each whole. */
export function lineMask(values: () => readonly string[]): (line: string) => string {
  return (line) => {
    const forms = formsOf(values(), (form) => form);
    if (!forms.length) return line;
    const marks = new Set<number>();
    wholes(line, forms, marks);
    return put(line, marks);
  };
}
