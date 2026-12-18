// A caller's value as a fal quote's words name it (fal-price.ts, fal-length-rule.ts). A job's input is the caller's own
// JSON, and a body of a few kB can nest it thousands of levels deep: JSON.stringify then runs out of stack (a RangeError,
// which would answer 500). So the words never write a value raw: they write it bounded, and name a value too deeply
// nested to write by its kind alone; a comparison with a listed value treats such a value as matching none.

/** The most characters of a value a quote's words show. */
export const FAL_SHOWN_MAX_CHARS = 200;

/** Why a fal job whose input is nested too deeply to write as JSON is refused (fal-gateway.ts falJob): it can't be sent. */
export const FAL_INPUT_TOO_DEEP = "refused: input is nested too deeply to send to fal as JSON. Send the model's input as fal documents it. Nothing was sent.";

/** `value` as JSON, or undefined when it is nested too deeply to write (JSON.stringify's RangeError). A key or a
 *  comparison with a value fal lists: undefined matches none. */
export function jsonKey(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch (error) {
    if (error instanceof RangeError) return undefined;
    throw error;
  }
}

/** `value` as a quote's words show it: its JSON, at most `most` characters, or, nested too deeply to write, its kind. */
export function shownJson(value: unknown, most = FAL_SHOWN_MAX_CHARS): string {
  const text = jsonKey(value);
  if (text === undefined && typeof value === "object" && value !== null) return Array.isArray(value) ? "a list nested too deeply to show" : "an object nested too deeply to show";
  return (text ?? String(value)).slice(0, most);
}
