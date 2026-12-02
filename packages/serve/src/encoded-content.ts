// What a string a tool's input schema marks as encoded bytes holds, as a tool check reads it (tool-quotas.ts
// checkedArguments). The string is decoded as its schema says (base64 or base64url, base16, quoted-printable, a data:
// URL), and then:
// - a message (a header block, then a body: RFC 5322, its MIME parts at any depth) is read as its text: its headers,
//   their encoded words decoded, and each part's body decoded from its transfer encoding and charset. A part that holds
//   binary (an attached PDF, an image) stands as a note of its size, under its own headers (its name and type). A part
//   attached as a file (it gives a filename, or says Content-Disposition: attachment) whose body is text (a CSV) is a
//   text attachment, apart from the message's own text;
// - text that is not a message (valid UTF-8, or UTF-16 that opens with a byte order mark) is a text attachment;
// - anything else is binary, and stands as a note of its size.
// A string marked with any other encoding (7bit, 8bit, binary, base32), or whose base64 or base16 is not clean and does
// not decode to text, is read as it was sent. So the host is sent the text a call carries, and only binary is left out;
// tool-quotas.ts gives the text attachments what room the message leaves. Nothing here reads a field's name or a word
// of the text.
import { isUtf8 } from "node:buffer";

/** A text attachment as the check holds it: its name (a part's filename, or what the caller names a field by; undefined
 *  when it gives none) and its whole text, which tool-quotas.ts cuts to the room the message leaves. */
export type TextAttachment = { readonly attachment: string | undefined; readonly text: string };
/** Text as the check holds it, in order: runs of the message's own text, and its text attachments where they stand. */
export type Pieces = readonly (string | TextAttachment)[];
/** What a marked string holds for the check: `text` to be checked, or the count of binary `bytes` left out. */
export type HeldContent = { readonly text: Pieces } | { readonly bytes: number };
/** What bytes hold: a message as its pieces, text that is no message, or binary's count. */
type Content = { readonly message: Pieces } | { readonly text: string } | { readonly bytes: number };

/** How a schema marks a string's bytes as encoded (encodingOf); `as-sent` is read as the string itself. */
export type ContentEncoding = "base64" | "base16" | "quoted-printable" | "data-url" | "as-sent";

/** How deep a message's multiparts and attached messages are read: a body deeper is read as text, as it is. */
const MESSAGE_DEPTH = 8;
/** How many parts of one message are read: the bodies after them are read as text, as they are. */
const MESSAGE_PARTS = 256;

/** The note a binary string, or a message's binary part, stands as in the check. */
export const binaryNote = (bytes: number): string => `[${bytes} bytes of encoded content, left out of the check]`;

/** How `schema` (a string's own, as tool-quotas.ts encodes finds it) says its bytes are encoded: a `format` of data-url,
 *  base64 (a `contentEncoding` of base64 or base64url, a `format` of byte or base64), base16, quoted-printable, or any
 *  other (`as-sent`). */
export function encodingOf(schema: Readonly<Record<string, unknown>>): ContentEncoding {
  const encoding = typeof schema.contentEncoding === "string" ? schema.contentEncoding.toLowerCase() : "";
  if (schema.format === "data-url") return "data-url";
  if (encoding === "base64" || encoding === "base64url" || schema.format === "byte" || schema.format === "base64") return "base64";
  if (encoding === "base16" || encoding === "quoted-printable") return encoding;
  return "as-sent";
}

/** What `value`, marked `encoding`, holds: a message's pieces as messageText reads them, text that is no message as a
 *  text attachment named `name`, or the count of its binary bytes. A value its encoding does not decode, or binary
 *  decoded from base64 or base16 that is not clean, is its own text, as sent. */
export function heldContent(value: string, encoding: ContentEncoding, name?: string): HeldContent {
  const decoded = decodedOf(value, encoding);
  if (!decoded) return { text: [value] };
  const held = contentOf(decoded.bytes, { parts: MESSAGE_PARTS }, 0);
  if ("bytes" in held) return decoded.clean ? held : { text: [value] };
  return { text: "message" in held ? held.message : [{ attachment: name, text: held.text }] };
}

/** Pieces as one text, each attachment whole. */
export const piecesText = (pieces: Pieces): string => pieces.map((piece) => (typeof piece === "string" ? piece : piece.text)).join("");

type Decoded = { readonly bytes: Buffer; readonly clean: boolean };
/** The parts of a message still to be read. */
type Left = { parts: number };

function decodedOf(value: string, encoding: ContentEncoding): Decoded | undefined {
  if (encoding === "base64") return base64Of(value);
  if (encoding === "base16") {
    const bare = value.replace(/\s+/g, "");
    return /^(?:[0-9A-Fa-f]{2})*$/.test(bare) ? { bytes: Buffer.from(bare, "hex"), clean: true } : undefined;
  }
  if (encoding === "quoted-printable") return { bytes: quotedPrintable(Buffer.from(value, "utf8").toString("latin1")), clean: true };
  if (encoding === "data-url") {
    const comma = value.startsWith("data:") ? value.indexOf(",") : -1;
    if (comma < 0) return undefined;
    return /;base64$/i.test(value.slice(5, comma)) ? base64Of(value.slice(comma + 1)) : { bytes: percentDecoded(value.slice(comma + 1)), clean: true };
  }
  return undefined;
}

/** Base64 or base64url decoded as a lenient decoder reads it (a stray character skipped), and whether it was clean. */
function base64Of(value: string): Decoded {
  const bare = value.replace(/\s+/g, "");
  return { bytes: Buffer.from(bare, "base64"), clean: /^[A-Za-z0-9+/_-]*={0,2}$/.test(bare) && bare.replace(/=+$/, "").length % 4 !== 1 };
}

/** `bytes` as a check reads them, `depth` parts deep in a message: a message's pieces, text, or binary's count. */
function contentOf(bytes: Buffer, left: Left, depth: number): Content {
  if (depth < MESSAGE_DEPTH) {
    const message = messageText(bytes.toString("latin1"), left, depth);
    if (message !== undefined) return { message };
  }
  const text = textOf(bytes);
  return text === undefined ? { bytes: bytes.length } : { text };
}

/** Text: UTF-8, or UTF-16 that opens with its byte order mark; undefined for anything else. */
function textOf(bytes: Buffer): string | undefined {
  const le = bytes[0] === 0xff && bytes[1] === 0xfe;
  if (le || (bytes[0] === 0xfe && bytes[1] === 0xff)) {
    try {
      return new TextDecoder(le ? "utf-16le" : "utf-16be", { fatal: true }).decode(bytes);
    } catch {
      return undefined;
    }
  }
  return isUtf8(bytes) ? bytes.toString("utf8") : undefined;
}

/** One entity of a message, its bytes as latin1: its header block, the blank line after it, its body, and its fields
 *  (each name lowercased, its first value, folded lines joined). */
type Entity = { readonly head: string; readonly gap: string; readonly body: string; readonly fields: ReadonlyMap<string, string> };

const FIELD = /^[\x21-\x39\x3b-\x7e]+:/;

/** `s` as an entity: undefined when a line of its header block is neither a field nor a folded line, or (unless `bare`,
 *  a MIME part, whose header block may be empty) it has no field. */
function entityOf(s: string, bare: boolean): Entity | undefined {
  const fields = new Map<string, string>();
  let last: string | undefined;
  for (let at = 0; at < s.length; ) {
    let end = s.indexOf("\n", at);
    if (end < 0) end = s.length;
    const line = s.slice(at, end).replace(/\r$/, "");
    if (line === "") {
      const after = Math.min(end + 1, s.length);
      return fields.size || bare ? { head: s.slice(0, at), gap: s.slice(at, after), body: s.slice(after), fields } : undefined;
    }
    const field = /^[ \t]/.test(line) ? undefined : FIELD.exec(line);
    if (field) {
      last = field[0].slice(0, -1).toLowerCase();
      if (fields.has(last)) last = undefined;
      else fields.set(last, line.slice(field[0].length).trim());
    } else if (/^[ \t]/.test(line) && at > 0) {
      if (last !== undefined) fields.set(last, `${fields.get(last)} ${line.trim()}`);
    } else return undefined;
    at = end + 1;
  }
  return fields.size ? { head: s, gap: "", body: "", fields } : undefined;
}

/** `s` (bytes as latin1) read as a message's pieces, or undefined when it does not open with a header block. */
function messageText(s: string, left: Left, depth: number): Pieces | undefined {
  const entity = entityOf(s, false);
  return entity && entityText(entity, left, depth, false);
}

/** An entity's pieces: its header block, then its body. `part`: it is a part of a multipart, which may be attached. */
function entityText({ head, gap, body, fields }: Entity, left: Left, depth: number, part: boolean): Pieces {
  return [`${wordsDecoded(head)}${gap}`, ...bodyText(body, fields, left, depth, part ? attachedAs(fields) : undefined)];
}

/** How a part is attached as a file: its name, when it gives a filename (Content-Disposition's, else Content-Type's
 *  `name`) or says Content-Disposition: attachment; undefined for a part of the message's own text. */
function attachedAs(fields: ReadonlyMap<string, string>): { readonly name: string | undefined } | undefined {
  const disposition = contentTypeOf(fields.get("content-disposition"));
  const named = disposition.params.get("filename*") ?? disposition.params.get("filename") ?? contentTypeOf(fields.get("content-type")).params.get("name");
  if (named === undefined && !(fields.has("content-disposition") && disposition.type === "attachment")) return undefined;
  return { name: named === undefined ? undefined : nameOf(named, disposition.params.has("filename*")) };
}

/** A part's filename as text: RFC 2231's charset'language'percent form (`extended`), else its encoded words decoded. */
function nameOf(raw: string, extended: boolean): string {
  const quoted = extended ? /^([^']*)'[^']*'(.*)$/.exec(raw) : null;
  return quoted ? charsetText(percentDecoded(quoted[2]!), quoted[1] || undefined) : wordsDecoded(raw);
}

/** An entity's body as pieces, by its Content-Type (text/plain when it has none) and Content-Transfer-Encoding: text
 *  that is the message's own, or one attachment (`attached`, a part attached as a file) that holds text; binary stands
 *  as its note either way. */
function bodyText(body: string, fields: ReadonlyMap<string, string>, left: Left, depth: number, attached?: { readonly name: string | undefined }): Pieces {
  if (depth >= MESSAGE_DEPTH || left.parts <= 0) return [looseText(body)];
  const { type, params } = contentTypeOf(fields.get("content-type"));
  const encoding = fields.get("content-transfer-encoding");
  const boundary = params.get("boundary");
  if (type.startsWith("multipart/") && boundary) return multipartText(transferDecoded(body, encoding).toString("latin1"), boundary, left, depth);
  left.parts -= 1;
  const bytes = transferDecoded(body, encoding);
  const held: Content = type.startsWith("text/") ? { text: charsetText(bytes, params.get("charset")) } : contentOf(bytes, left, depth + 1);
  if ("bytes" in held) return [binaryNote(held.bytes)];
  if (!attached) return "message" in held ? held.message : [held.text];
  return [{ attachment: attached.name, text: "message" in held ? piecesText(held.message) : held.text }];
}

/** A multipart body as pieces: its preamble and epilogue as they are, each part read as an entity, the delimiters kept. */
function multipartText(body: string, boundary: string, left: Left, depth: number): Pieces {
  const dash = `--${boundary}`;
  const out: (string | TextAttachment)[] = [];
  let at = 0;
  let parts = 0;
  let closed = false;
  for (let found = delimiterAt(body, dash, 0); found >= 0 && !closed; found = delimiterAt(body, dash, at)) {
    // The line break before a delimiter is the delimiter's.
    const cut = Math.max(at, found - (found >= 2 && body[found - 2] === "\r" ? 2 : found >= 1 ? 1 : 0));
    const segment = body.slice(at, cut);
    out.push(...(parts ? partText(segment, left, depth) : [looseText(segment)]), body.slice(cut, found));
    const end = body.indexOf("\n", found);
    at = end < 0 ? body.length : end + 1;
    closed = body.startsWith(`${dash}--`, found);
    out.push(body.slice(found, at));
    parts += 1;
  }
  if (!parts) return [looseText(body)];
  // After the last delimiter: the epilogue once closed, else a part that runs to the end.
  out.push(...(closed ? [looseText(body.slice(at))] : partText(body.slice(at), left, depth)));
  return out;
}

/** Where the next line from `from` that is `dash` (a boundary's delimiter, or its close) starts; -1 for none. */
function delimiterAt(body: string, dash: string, from: number): number {
  for (let i = body.indexOf(dash, from); i >= 0; i = body.indexOf(dash, i + 1)) {
    if (i > 0 && body[i - 1] !== "\n") continue;
    const after = body[i + dash.length];
    if (after === undefined || after === "-" || after === "\r" || after === "\n" || after === " " || after === "\t") return i;
  }
  return -1;
}

function partText(segment: string, left: Left, depth: number): Pieces {
  const entity = entityOf(segment, true);
  return entity ? entityText(entity, left, depth + 1, true) : [looseText(segment)];
}

/** A Content-Type's type (text/plain when there is none) and its parameters (each name lowercased, quotes taken off). */
function contentTypeOf(value: string | undefined): { type: string; params: ReadonlyMap<string, string> } {
  const params = new Map<string, string>();
  if (!value) return { type: "text/plain", params };
  const semi = value.indexOf(";") < 0 ? value.length : value.indexOf(";");
  for (const [, name, raw] of value.slice(semi).matchAll(/;\s*([^\s=;]+)\s*=\s*("(?:[^"\\]|\\.)*"|[^\s;]*)/g)) {
    const key = name!.toLowerCase();
    if (!params.has(key)) params.set(key, raw!.startsWith('"') && raw!.length > 1 ? raw!.slice(1, -1).replace(/\\(.)/g, "$1") : raw!);
  }
  return { type: value.slice(0, semi).trim().toLowerCase() || "text/plain", params };
}

function transferDecoded(body: string, encoding: string | undefined): Buffer {
  const name = encoding?.trim().toLowerCase();
  if (name === "base64") return Buffer.from(body, "base64");
  if (name === "quoted-printable") return quotedPrintable(body);
  return Buffer.from(body, "latin1");
}

/** Quoted-printable (`s` as latin1) decoded: =XX a byte, a soft line break taken out. */
function quotedPrintable(s: string): Buffer {
  const out = Buffer.alloc(s.length);
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x3d) {
      const hex = s.slice(i + 1, i + 3);
      if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
        out[n++] = parseInt(hex, 16);
        i += 2;
        continue;
      }
      const soft = /^[ \t]*\r?\n/.exec(s.slice(i + 1, i + 80));
      if (soft) {
        i += soft[0].length;
        continue;
      }
    }
    out[n++] = c & 0xff;
  }
  return out.subarray(0, n);
}

/** A data: URL's percent-encoded data as bytes. */
function percentDecoded(data: string): Buffer {
  const pieces: Buffer[] = [];
  let last = 0;
  for (const match of data.matchAll(/%([0-9A-Fa-f]{2})/g)) {
    pieces.push(Buffer.from(data.slice(last, match.index), "utf8"), Buffer.of(parseInt(match[1]!, 16)));
    last = match.index + 3;
  }
  pieces.push(Buffer.from(data.slice(last), "utf8"));
  return Buffer.concat(pieces);
}

/** `bytes` as text in `charset` (a label TextDecoder knows); with none, or ASCII or UTF-8 said, UTF-8 when they are,
 *  else windows-1252, so every byte reads as a character. */
function charsetText(bytes: Buffer, charset: string | undefined): string {
  const label = charset?.trim().toLowerCase() ?? "";
  if (!label || label === "us-ascii" || label === "ascii" || label === "utf-8" || label === "utf8") return isUtf8(bytes) ? bytes.toString("utf8") : new TextDecoder("windows-1252").decode(bytes);
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    return charsetText(bytes, undefined);
  }
}

/** Bytes as latin1, read as text with no charset said. */
const looseText = (s: string): string => charsetText(Buffer.from(s, "latin1"), undefined);

const WORD = /=\?([^?\s]+)\?([BbQq])\?([^?\s]*)\?=/g;
const WORD_GAP = /(=\?[^?\s]+\?[BbQq]\?[^?\s]*\?=)\s+(?==\?[^?\s]+\?[BbQq]\?)/g;

/** A header block (bytes as latin1, read as UTF-8 when they are) with its encoded words (RFC 2047) decoded, the space
 *  between two of them taken out. */
function wordsDecoded(head: string): string {
  const raw = Buffer.from(head, "latin1");
  const text = isUtf8(raw) ? raw.toString("utf8") : head;
  return text.replace(WORD_GAP, "$1").replace(WORD, (_, charset: string, kind: string, data: string) => charsetText(kind === "B" || kind === "b" ? Buffer.from(data, "base64") : quotedPrintable(data.replace(/_/g, " ")), charset.split("*")[0]));
}
