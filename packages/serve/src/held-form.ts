// How far past where a held value starts it may run in text, in any spelling the redactor finds it in (redact/secrets.ts
// redactSecrets: as written, JSON-escaped, base64 at each offset, hex and percent-encoded). Every reader that redacts a
// head of a long text (key-refusal.ts redacted, redactedLive, the pieces of redactedAnswer, a stored cut's held-back
// tail) reads this much past what it shows, so a value that starts where it shows ends inside what it read and is found
// whole. A module with no imports, so whatever sizes a read by the redactor's bound can take it from here.

/** The most characters of text one character (UTF-16 code unit) of a held value takes in any spelling the redactor
 *  finds: percent-encoded, a character outside ASCII in the Basic Multilingual Plane is three UTF-8 bytes, each `%XX`,
 *  so nine. Every other spelling is narrower: JSON's `\uXXXX` six, a pair of surrogates percent-encoded twelve for two
 *  units (six each), hex two for each UTF-8 byte (six), base64 four for each three bytes (four). */
export const WIDEST_FORM_PER_CHARACTER = 9;

/** The widest a value of `values` runs in text, in characters: WIDEST_FORM_PER_CHARACTER for each character of the
 *  longest, and 16 more (a spelling's quotes or a split's line break). */
export const widestForm = (values: readonly string[]): number => WIDEST_FORM_PER_CHARACTER * values.reduce((most, value) => Math.max(most, value.length), 0) + 16;
