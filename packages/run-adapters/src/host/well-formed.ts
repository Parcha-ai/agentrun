/** A `\udXXX` escape in JSON.stringify's output, after an even run of backslashes (a real escape, not an escaped backslash
 *  and text): JSON.stringify writes a whole surrogate pair as its character, so an escaped surrogate is always a lone one. */
const LONE_SURROGATE_ESCAPE = /(?<!\\)((?:\\\\)*)\\u[dD][89a-fA-F][0-9a-fA-F]{2}/g;

/** Repair a complete JSON.stringify message, including keys and text returned by toJSON. */
export function wellFormedJson(text: string): string {
  return text.replace(LONE_SURROGATE_ESCAPE, "$1\\ufffd");
}

/** Keep the original value when its JSON needs no repair or the channel must handle a serialization error. */
export function wellFormed<T>(value: T): T {
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch {
    return value;
  }
  if (text === undefined) return value;
  const repaired = wellFormedJson(text);
  return repaired === text ? value : JSON.parse(repaired) as T;
}
