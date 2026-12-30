// Who sent a message, read in one place for everything that depends on it: a trigger's rules on /from, a thread's sender,
// the DMARC verdict's domain and whose mail a Sent folder holds. The sender counts only where the message's header has
// exactly one From line and that line names exactly one plain address: the address alone, or a display name and the
// address in angle brackets. The line is read here from the message's own bytes, and the address counts only when the
// mail parser reads the same one, so neither reading alone names a sender. Anything else is an uncertain sender: `address`
// is empty, equal to no address, and `uncertain` is what the From said, as text for a reader.
import { domainToASCII, domainToUnicode } from "node:url";

/** A message's sender: its address, empty when it is uncertain, and then what its From said. */
export type Sender = { address: string; uncertain?: string };

/** The most characters of an address that is read, and of an uncertain From that is shown. */
const ADDRESS_CHARS = 320;
/** What a reader is shown for a message with no From line. */
const NO_FROM = "(no From line)";

/** Control characters, a tab apart (it may stand in a display name). */
const CONTROL = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f]/;
/** Characters a reader wouldn't see: controls, those that hide or reorder text, fillers, variation selectors and the blank
 *  braille cell. Cut from an uncertain From's text. */
const UNSEEN = /[\p{C}\p{Default_Ignorable_Code_Point}\u2800]/gu;
/** A From's one mailbox: a display name (words, quoted strings, encoded words) and `<address>`, or the address alone. No
 *  comment, group, list or route: their characters stand only inside a quoted string. */
const MAILBOX = /^(?:(?:"(?:[^"\\]|\\.)*"|[^<>(),:;"\\])*<([^<>]*)>|([^\s<>(),:;"\\]+))$/;
const ATOM = "[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+";
const LABEL = "[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?";
/** A plain address: an unquoted local part and a domain of ASCII labels, with nothing in or round it. */
const ADDRESS = new RegExp(`^(${ATOM}(?:\\.${ATOM})*)@(${LABEL}(?:\\.${LABEL})*)$`);

/** ASCII letters lowercased and nothing else. */
const folded = (text: string) => text.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());

/** The values of a message's From lines, unfolded, from `source`: its bytes, from the header's start; and whether the header
 *  ends within them (when it doesn't, another From line may follow). */
function fromLines(source: Buffer): { lines: string[]; whole: boolean } {
  const text = source.toString("utf8");
  const end = /^\r?\n|\r?\n\r?\n/.exec(text);
  const lines = text.slice(0, end?.index).replace(/\r?\n(?=[ \t])/g, "").split(/\r?\n/).flatMap((line) => /^from[ \t]*:(.*)$/is.exec(line)?.[1] ?? []);
  return { lines, whole: end !== null };
}

/** The plain address a From line's value names, its local part and its domain as written; undefined when it names none, or
 *  names it in any other form. */
function plainAddress(value: string): { local: string; domain: string } | undefined {
  if (CONTROL.test(value)) return undefined;
  const mailbox = MAILBOX.exec(value.replace(/^[ \t]+|[ \t]+$/g, ""));
  const written = mailbox?.[1] ?? mailbox?.[2] ?? "";
  if (written.length > ADDRESS_CHARS) return undefined;
  const [, local, domain] = ADDRESS.exec(written) ?? [];
  // `=?` starts an encoded word, whose characters an unquoted local part may hold.
  return local === undefined || domain === undefined || local.includes("=?") ? undefined : { local, domain };
}

/** The sender of the message whose bytes, from the header's start, are `source`; `parsed`, every address the mail parser
 *  read in its From. An `xn--` domain counts only when it decodes and encodes back to itself, and is given decoded. */
export function senderOf(source: Buffer, parsed: readonly string[]): Sender {
  const { lines, whole } = fromLines(source);
  const uncertain = (): Sender => ({ address: "", uncertain: [...lines.join(" | ").replace(/\s+/g, " ").replace(UNSEEN, "").trim()].slice(0, ADDRESS_CHARS).join("") || NO_FROM });
  const plain = whole && lines.length === 1 && parsed.length === 1 ? plainAddress(lines[0]!) : undefined;
  if (!plain) return uncertain();
  const ascii = folded(plain.domain);
  const encoded = ascii.split(".").some((label) => label.startsWith("xn--"));
  const domain = encoded ? domainToUnicode(ascii) : plain.domain;
  if (encoded && (!domain || domainToASCII(domain) !== ascii)) return uncertain();
  const at = parsed[0]!.lastIndexOf("@");
  const theirs = parsed[0]!.slice(at + 1);
  if (at < 1 || parsed[0]!.slice(0, at) !== plain.local || (encoded ? domainToASCII(theirs) : folded(theirs)) !== ascii) return uncertain();
  return { address: `${plain.local}@${domain}` };
}
