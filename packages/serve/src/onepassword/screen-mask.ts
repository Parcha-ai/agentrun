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
import { base64Needles, MIN_SECRET } from "../redact/secrets.js";

type Forms = { exact: string[]; hex: string[] };

/** Use the journal's base64 alignments for values in longer blobs. Match standalone encodings too, including
 *  their final partial sextet and padding. Only hex ignores case, and only ASCII so byte indexes stay put. */
function formsOf(values: readonly string[], encode: (form: string) => string = (form) => form): Forms {
  const exact = new Set<string>();
  const hex: string[] = [];
  for (const value of values) {
    if (value.length < MIN_SECRET) continue;
    exact.add(encode(value));
    // A decoded RPC string can itself contain JSON, for example a tool's output.
    exact.add(encode(JSON.stringify(value).slice(1, -1)));
    const bytes = Buffer.from(value);
    exact.add(bytes.toString("base64"));
    exact.add(bytes.toString("base64url"));
    for (const needle of base64Needles(bytes)) exact.add(needle);
    hex.push(bytes.toString("hex"));
  }
  return { exact: [...exact], hex };
}

const lowerHex = (text: string) => text.replace(/[A-F]/g, (c) => c.toLowerCase());

/** Where a stream's scan is between chunks: in an escape sequence or not, and just past a line break. `sequencesOnly`
 *  passes over escape sequences alone, keeping every other character. */
type Scan = { mode: "text" | "esc" | "esc1" | "csi" | "osc" | "oscEsc"; afterBreak: boolean; sequencesOnly?: boolean };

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
    else if (scan.sequencesOnly) {
      text += c;
      at.push(i);
    }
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
  return (text: string, forms: Forms) => {
    const marks = exact(text, forms.exact);
    for (const i of hex(lowerHex(text), forms.hex)) marks.add(i);
    return marks;
  };
}

/** A stream mask over text of `encode`'s alphabet: one per stream, chunk by chunk. Each chunk is matched twice: as a
 *  person sees it (a value a terminal UI coloured, wrapped or indented), and as it is (a value inside an escape
 *  sequence's payload, a link's URL, which a person does not see but the bytes still carry). */
function chunks(values: () => readonly string[], encode: (form: string) => string): (chunk: string) => string {
  const scan: Scan = { mode: "text", afterBreak: false };
  let seenMatch = formMatcher();
  let rawMatch = formMatcher();
  let last: readonly string[] = [];
  let raw: Forms = { exact: [], hex: [] };
  let seen = raw;
  return (chunk) => {
    const given = values();
    if (given.length !== last.length || given.some((value, i) => value !== last[i])) {
      last = [...given];
      raw = formsOf(given, encode);
      seen = { exact: [...new Set(raw.exact.map(seenForm))].filter((form) => form.length >= MIN_SECRET), hex: raw.hex };
    }
    const { text, at } = visible(chunk, scan);
    if (!raw.exact.length) {
      seenMatch = formMatcher();
      rawMatch = formMatcher();
      return chunk;
    }
    // A line break or other control character inside a value is never put as `*`: a value of many lines keeps its lines.
    const marks = new Set([...rawMatch(chunk, raw)].filter((i) => chunk[i]! >= " " && chunk[i] !== "\x7f"));
    for (const i of seenMatch(text, seen)) marks.add(at[i]!);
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

/** The front gets two completed streams without the write order. Test each stream and both joins
 *  independently, always reading the original bytes so one match cannot obscure another. */
export function completedMask(values: readonly string[], stdout: string, stderr: string): { stdout: string; stderr: string } {
  if (!values.length) return { stdout, stderr };
  const out = Buffer.from(stdout), err = Buffer.from(stderr);
  const mask = (bytes: Buffer) => byteMask(() => values)(bytes);
  if (!out.length || !err.length) return { stdout: mask(out).toString(), stderr: mask(err).toString() };
  const forward = mask(Buffer.concat([out, err]));
  const reverse = mask(Buffer.concat([err, out]));
  const shown = (bytes: Buffer, first: Buffer, last: Buffer) => {
    const cut = mask(Buffer.from(bytes));
    for (let i = 0; i < bytes.length; i++) {
      if (first[i] !== bytes[i] || last[i] !== bytes[i]) cut[i] = 0x2a;
    }
    return cut;
  };
  const left = shown(out, forward, reverse.subarray(err.length));
  const right = shown(err, reverse, forward.subarray(out.length));
  const forms = formsOf(values, (form) => Buffer.from(form).toString("latin1"));
  // Each stream as it is, without its escape sequences, and as a terminal shows it: neither a colour code nor a line
  // break between fragments may hide them. A match in a projection covers the raw bytes from its first character to
  // its last, whatever lies between them.
  const raw = (bytes: Buffer): Seen => ({ text: bytes.toString("latin1"), at: (i) => i });
  const projected = (sequencesOnly: boolean) => (bytes: Buffer): Seen => {
    const { text, at } = visible(bytes.toString("latin1"), { mode: "text", afterBreak: false, sequencesOnly });
    return { text, at: (i) => at[i]! };
  };
  const both = (x: Seen, y: Seen, needles: readonly string[]) =>
    alternating(x, y, left, right, needles) && alternating(y, x, right, left, needles);
  const hex = ({ text, at }: Seen) => ({ text: lowerHex(text), at });
  if (![raw, projected(true), projected(false)].every((view) => {
    const a = view(out), b = view(err);
    return both(a, b, forms.exact) && both(hex(a), hex(b), forms.hex);
  })) {
    left.fill(0x2a);
    right.fill(0x2a);
  }
  return { stdout: left.toString(), stderr: right.toString() };
}

/** A stream's text as searched, and where each of its characters is in the stream's bytes. */
type Seen = { text: string; at: (i: number) => number };

/** For a value ABC, one completed stream can contain AC and the other B. Look for a prefix
 *  immediately followed by a suffix, then check for the missing middle in the other stream.
 *  Bound the cache and the bytes searched. If repetition exhausts the budget, withhold both streams. */
function alternating(outerSeen: Seen, innerSeen: Seen, cut: Buffer, middle: Buffer, forms: readonly string[]): boolean {
  const { text: outer } = outerSeen, { text: inner } = innerSeen;
  const mark = (bytes: Buffer, { at }: Seen, from: number, to: number) => bytes.fill(0x2a, at(from), at(to - 1) + 1);
  let budget = 8_000_000 + 32 * (outer.length + inner.length);
  for (const form of forms) {
    if (form.length > outer.length + inner.length || !outer.includes(form.at(-1)!)) continue;
    // Two cuts leave at least one of three disjoint blocks intact. Skip unrelated output cheaply.
    const n = Math.floor(form.length / 3);
    if (![form.slice(0, n), form.slice(n, n * 2), form.slice(n * 2)].some((part) => outer.includes(part) || inner.includes(part))) continue;

    // Repeated lines can give the same prefix and suffix thousands of times. Search the other
    // stream once per split, including misses. Cache offsets only, never copies of the output.
    const checked = new Map<string, boolean>();
    const markMiddle = (from: number, to: number) => {
      const key = `${from}:${to}`;
      const known = checked.get(key);
      if (known !== undefined) return known;
      if ((budget -= inner.length) < 0) return undefined;
      const missing = form.slice(from, to);
      const first = inner.indexOf(missing);
      for (let pos = first; pos !== -1; pos = inner.indexOf(missing, pos + 1)) {
        if ((budget -= missing.length) < 0) return undefined;
        mark(middle, innerSeen, pos, pos + missing.length);
      }
      if (checked.size < 256) checked.set(key, first !== -1);
      return first !== -1;
    };
    for (let at = outer.indexOf(form[0]!); at !== -1; at = outer.indexOf(form[0]!, at + 1)) {
      // Each possible end of the prefix in this occurrence, including a one-byte prefix.
      for (let i = 1; i < form.length - 1 && at + i < outer.length && outer[at + i - 1] === form[i - 1]; i++) {
        if ((budget -= form.length) < 0) return false;
        const next = outer[at + i]!;
        const earliest = Math.max(i + 1, form.length - (outer.length - at - i));
        for (let j = form.indexOf(next, earliest); j !== -1 && j - i <= inner.length; j = form.indexOf(next, j + 1)) {
          const end = at + i + form.length - j;
          if (outer[end - 1] !== form.at(-1)) continue;
          if ((budget -= end - at) < 0) return false;
          if (!outer.startsWith(form.slice(j), at + i)) continue;
          const found = markMiddle(i, j);
          if (found === undefined) return false;
          if (found) mark(cut, outerSeen, at, end);
        }
      }
    }
  }
  return true;
}

/** The bridge and Codex give the CLI both streams together. Mask each on its own (stderr may interrupt a split value on
 *  stdout), and in the order the CLI sees them (the command can write a value partly on each). */
export function commandMask(values: () => readonly string[]): (data: Buffer, stream: "stdout" | "stderr") => Buffer {
  const merged = byteMask(values);
  const separate = { stdout: byteMask(values), stderr: byteMask(values) };
  return (data, stream) => {
    if (!values().length) return data;
    const together = merged(data);
    const alone = separate[stream](data);
    if (alone === data) return together;
    if (together === data) return alone;
    // Both masks changed bytes. Combine their marks without changing the original buffer.
    for (let i = 0; i < data.length; i++) if (alone[i] !== data[i]) together[i] = alone[i]!;
    return together;
  };
}

/** `text` with each whole occurrence of each of `forms` put as `*`s. */
function masked(text: string, forms: Forms): string {
  const marks = new Set<number>();
  wholes(text, forms.exact, marks);
  wholes(lowerHex(text), forms.hex, marks);
  return put(text, marks);
}

/** A select's options as a person is shown them: each masked and, where the mask makes two alike (lines that differ
 *  only in values of one length), each later twin given its count, " (2)", or a higher one where that text is offered
 *  already, as pi-pane-extension's distinctOptions does for pi's own picks. pi answers a pick by its text, so each shown
 *  option must name one offered option: dialogAnswer finds the pick by its place here. Options the mask leaves alone
 *  are as offered. */
function shownOptions(options: readonly string[], given: Forms): string[] {
  const shown = options.map((option) => masked(option, given));
  if (shown.every((one, i) => one === options[i])) return shown;
  const taken = new Set(shown);
  const seen = new Map<string, number>();
  return shown.map((line) => {
    const count = (seen.get(line) ?? 0) + 1;
    seen.set(line, count);
    if (count === 1) return line;
    let n = count;
    while (taken.has(`${line} (${n})`)) n += 1;
    const option = `${line} (${n})`;
    taken.add(option);
    return option;
  });
}

/** A person's answer to a dialog of pi's (pi-attach.ts), with what the mask hid put back, so pi gets an answer it can
 *  match: the dialog went out masked (lineMask), and the person picked or edited what they were shown.
 *
 *  - `select`: a value pi offered as an option, picked by its masked text, goes back as pi offered it (pi finds the
 *    option it offered by its text). Two options the mask made alike were shown apart (shownOptions), and each goes
 *    back as its own.
 *  - `editor`: a run of `*`s goes back as the exact text it hid in the prefill, when its length identifies that
 *    text unambiguously. A literal run of stars of the same length also makes the choice ambiguous.
 *
 *  Anything else (an input's text, a confirm, a cancel) goes as the person sent it. `request`: the dialog's line, as pi
 *  wrote it. Never throws. */
export function dialogAnswer(request: string, answer: Record<string, unknown>, values: readonly string[]): Record<string, unknown> {
  const value = answer.value;
  const given = values.filter((one) => one.length >= MIN_SECRET);
  if (typeof value !== "string" || !value.includes("*") || !given.length) return answer;
  let asked: { method?: unknown; options?: unknown; prefill?: unknown } | null;
  try {
    asked = JSON.parse(request) as typeof asked;
  } catch {
    return answer;
  }
  if (asked?.method === "select" && Array.isArray(asked.options)) {
    const options = asked.options;
    if (!options.every((option): option is string => typeof option === "string")) return answer;
    // By its place among the options as shown, not the first whose mask reads so: two may mask alike.
    const at = shownOptions(options, formsOf(given)).indexOf(value);
    return at < 0 || options[at] === value ? answer : { ...answer, value: options[at] };
  }
  if (asked?.method === "editor" && typeof asked.prefill === "string") {
    const prefill = asked.prefill;
    const original = new Map<number, string | undefined>();
    for (const match of masked(prefill, formsOf(given)).matchAll(/\*+/g)) {
      const length = match[0].length;
      const text = prefill.slice(match.index, match.index + length);
      original.set(length, original.has(length) && original.get(length) !== text ? undefined : text);
    }
    const out = value.replace(/\*+/g, (stars) => original.get(stars.length) ?? stars);
    return out === value ? answer : { ...answer, value: out };
  }
  return answer;
}

/** A whole line with each value in it masked: pi's RPC lines, each whole and JSON. Each string in the line (a key's
 *  too) is masked as decoded, and the line written again, so a mask never touches the JSON around a string (a value
 *  that starts with a quote, once matched across one, would break the line). A line that is not JSON is masked as
 *  text, each value as written and as JSON writes it. */
export function lineMask(values: () => readonly string[]): (line: string) => string {
  // pi streams an answer as deltas of each content block (message_update: text_delta, thinking_delta, toolcall_delta,
  // by contentIndex), which a client appends: a value split across two deltas is whole on its screen. Each block's deltas
  // go through a stream mask of their own, from its start to its end; the block's end carries its whole content, which
  // the walk below masks as any string.
  const blocks = new Map<string, (chunk: string) => string>();
  return (line) => {
    const given = formsOf(values());
    if (!given.exact.length) return line;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return masked(line, given);
    }
    let changed = false;
    const event = parsed as { type?: unknown; assistantMessageEvent?: { type?: unknown; contentIndex?: unknown; delta?: unknown } } | null;
    if (event?.type === "message_start" || event?.type === "message_end") blocks.clear();
    const part = event?.type === "message_update" ? event.assistantMessageEvent : undefined;
    if (part && typeof part.type === "string" && part.type.includes("_")) {
      const at = part.type.lastIndexOf("_");
      const key = `${part.type.slice(0, at)}:${String(part.contentIndex)}`;
      const step = part.type.slice(at + 1);
      if (step === "start" || step === "end") blocks.delete(key);
      else if (step === "delta" && typeof part.delta === "string") {
        let mask = blocks.get(key);
        if (!mask) blocks.set(key, (mask = streamMask(values)));
        const out = mask(part.delta);
        if (out !== part.delta) {
          part.delta = out;
          changed = true;
        }
      }
    }
    const walk = (node: unknown): unknown => {
      if (typeof node === "string") {
        const out = masked(node, given);
        if (out !== node) changed = true;
        return out;
      }
      if (Array.isArray(node)) return node.map(walk);
      if (node && typeof node === "object") return Object.fromEntries(Object.entries(node).map(([key, inner]) => [walk(key), walk(inner)]));
      return node;
    };
    const out = walk(parsed);
    // A select's options, masked, kept apart where the mask makes two alike (dialogAnswer maps a pick back by place).
    const asked = parsed as { type?: unknown; method?: unknown; options?: unknown } | null;
    if (changed && asked?.type === "extension_ui_request" && asked.method === "select" && Array.isArray(asked.options)) {
      const options = asked.options;
      if (options.every((option): option is string => typeof option === "string")) (out as { options: string[] }).options = shownOptions(options, given);
    }
    return changed ? JSON.stringify(out) : line;
  };
}
