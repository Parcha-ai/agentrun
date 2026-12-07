// A 1Password reference: where a value lives in the operator's 1Password, never the value. Two forms:
//
//   op://<vault>/<item>[/<section>]/<field>[?attribute=<a>|?ssh-format=openssh]   1Password's own secret reference
//   op-env://<environment-id>/<VARIABLE>                                          one variable of a 1Password Environment
//
// 1Password defines the first (https://developer.1password.com/docs/cli/secret-reference-syntax): each part a name or an
// ID, of letters, digits, spaces, `-`, `_` and `.`; a part with any other character is named by its ID. 1Password has no
// URI for an Environment's variable, so the second is AgentRun's own. A reference is no secret (the scrubber leaves
// `op://` placeholders alone, secret-rules.ts), but it is resolved only on the server, and only for a run its owner
// granted it to.

/** The characters a part of an `op://` reference may hold, as 1Password states them. */
const PART = /^[A-Za-z0-9 _.-]+$/;
/** The query attributes 1Password reads a field with. */
const ATTRIBUTES = new Set(["type", "value", "title", "id", "purpose", "otp", "totp"]);
/** An Environment's id: 1Password's are 26 lowercase letters and digits; anything of that alphabet up to 64 is let by. */
const ENVIRONMENT_ID = /^[A-Za-z0-9]{1,64}$/;
/** A variable's name, as a shell takes it. */
const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
/** The longest reference taken, either form. */
export const MAX_REF = 512;

export type VaultRef =
  | { kind: "item"; ref: string; vault: string; item: string; section?: string; field: string; query?: string }
  | { kind: "environment"; ref: string; environment: string; variable: string };

/** Whether `text` is written as a reference (either scheme), parsed or not: a value that starts so is never taken as a
 *  literal key, so a mistyped reference is refused rather than sent to a provider as if it were the key. */
export const looksLikeRef = (text: string): boolean => /^op(-env)?:\/\//i.test(text.trim());

/** `text` parsed as a reference, or why it is none, in words that hold the reference's shape and never a value. */
export function parseRef(text: string): VaultRef | { error: string } {
  if (text.length > MAX_REF) return { error: `a reference is at most ${MAX_REF} characters` };
  if (text !== text.trim()) return { error: "a reference has no leading or trailing space" };
  if (text.startsWith("op-env://")) {
    const parts = text.slice("op-env://".length).split("/");
    if (parts.length !== 2) return { error: "an Environment reference is op-env://<environment-id>/<VARIABLE>" };
    const [environment, variable] = parts as [string, string];
    if (!ENVIRONMENT_ID.test(environment)) return { error: "an Environment's id is letters and digits (its ID in 1Password, not its name)" };
    if (!VARIABLE.test(variable)) return { error: "a variable's name is letters, digits and _, not starting with a digit" };
    return { kind: "environment", ref: text, environment, variable };
  }
  if (!text.startsWith("op://")) return { error: "a reference starts op:// (a vault item) or op-env:// (an Environment's variable)" };
  const [path, query, ...extra] = text.slice("op://".length).split("?");
  if (extra.length) return { error: "a reference has one ? at most" };
  const parts = path!.split("/");
  if (parts.length !== 3 && parts.length !== 4) return { error: "a reference is op://<vault>/<item>/<field> or op://<vault>/<item>/<section>/<field>" };
  if (parts.some((part) => !PART.test(part) || !part.trim())) return { error: "each part of a reference is a name or ID of letters, digits, spaces, -, _ and . (use the ID of one with other characters)" };
  if (query !== undefined) {
    const [key, value, ...more] = query.split("=");
    const known = !more.length && ((key === "attribute" && ATTRIBUTES.has(value ?? "")) || (key === "ssh-format" && value === "openssh"));
    if (!known) return { error: `a reference's query is ?attribute=<${[...ATTRIBUTES].join("|")}> or ?ssh-format=openssh` };
  }
  const [vault, item] = parts as [string, string];
  const [section, field] = parts.length === 4 ? [parts[2], parts[3]!] : [undefined, parts[2]!];
  return { kind: "item", ref: text, vault, item, ...(section !== undefined ? { section } : {}), field, ...(query !== undefined ? { query } : {}) };
}

/** `text` as a reference, or a thrown Error with parseRef's words. */
export function refOf(text: string): VaultRef {
  const parsed = parseRef(text);
  if ("error" in parsed) throw new Error(parsed.error);
  return parsed;
}
