// A codemode script's values as both of its hosts read them: the run's own process (meta-tools.ts, codemode-python.ts)
// and the jailed script host (script-host.ts), which runs the engine in a child of its own. This file imports nothing,
// so the jail's read set holds it and no more of the server.

/** A Python identifier for a tool's name as a script's `tools` gives it: its JavaScript one (scriptStart's jsName) with
 *  each character Python's identifiers lack (`$`, and any non-ASCII one) as `_`. */
export const pythonName = (jsName: string) => jsName.replace(/[^A-Za-z0-9_]/g, "_");

/** A value out of Monty as JSON: a dict is an object (its keys as strings), a set or tuple an array, an int too big for a
 *  number its digits, bytes base64. */
export function plain(value: unknown): unknown {
  if (value instanceof Map) return Object.fromEntries([...value].map(([key, inner]) => [String(key), plain(inner)]));
  if (value instanceof Set || Array.isArray(value)) return [...value].map(plain);
  if (typeof value === "bigint") return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString("base64");
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, plain(inner)]));
  return value;
}

/** A Python call's arguments as its tool takes them: one dict, keyword arguments, or both (the keywords win); else why
 *  not. */
export function argumentsOf(call: { readonly functionName: string; readonly args: readonly unknown[]; readonly kwargs: unknown }): Record<string, unknown> | string {
  const given = call.args.map(plain);
  const keywords = plain(call.kwargs) as Record<string, unknown>;
  if (given.length > 1 || (given.length === 1 && (given[0] === null || typeof given[0] !== "object" || Array.isArray(given[0])))) return `${call.functionName}() takes one dict of arguments, or keyword arguments`;
  return { ...((given[0] as Record<string, unknown> | undefined) ?? {}), ...keywords };
}

/** An image as a script shows one: its data, base64, and its type. */
export interface ScriptImage {
  data: string;
  mimeType: string;
}

/** Every image in `value` (`{ type: "image", data }`), in order. */
export function imagesIn(value: unknown): ScriptImage[] {
  if (Array.isArray(value)) return value.flatMap(imagesIn);
  if (value === null || typeof value !== "object") return [];
  const record = value as Record<string, unknown>;
  if (record.type === "image" && typeof record.data === "string") return [{ data: record.data, mimeType: typeof record.mimeType === "string" ? record.mimeType : "image/png" }];
  return Object.values(record).flatMap(imagesIn);
}
