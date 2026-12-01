// What crosses the runner API's hop: JSON, with the few kinds a store's answers and a journal's records hold that JSON
// alone loses tagged in place (a Map, a Set, a Date, bytes, an error, undefined, a bigint, a number JSON can't write).
// An object of the caller's own with a `$` key is tagged too, so no data is ever read as a tag. Functions and symbols
// never cross (the claim scope's answers are data alone: claim-scope.ts dataOnly). Decoding builds plain values only:
// nothing in a request names a class or a prototype.
const TAG = "$";

type Tagged =
  | { $: "u" }
  | { $: "map"; v: [unknown, unknown][] }
  | { $: "set"; v: unknown[] }
  | { $: "date"; v: string }
  | { $: "bytes"; v: string }
  | { $: "error"; name: string; message: string; fields: Record<string, unknown> }
  | { $: "big"; v: string }
  | { $: "num"; v: "NaN" | "Infinity" | "-Infinity" }
  | { $: "obj"; v: Record<string, unknown> };

/** `value` as JSON-safe data, every kind JSON loses tagged in place. */
export function encodeWire(value: unknown, seen = new Set<object>()): unknown {
  if (value === undefined) return { [TAG]: "u" };
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : { [TAG]: "num", v: String(value) };
  if (typeof value === "bigint") return { [TAG]: "big", v: value.toString() };
  if (typeof value === "function" || typeof value === "symbol") return { [TAG]: "u" };
  if (seen.has(value)) throw new TypeError("the runner API carries no cyclic value");
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => encodeWire(item, seen));
    if (value instanceof Map) return { [TAG]: "map", v: [...value].map(([k, v]) => [encodeWire(k, seen), encodeWire(v, seen)]) };
    if (value instanceof Set) return { [TAG]: "set", v: [...value].map((v) => encodeWire(v, seen)) };
    if (value instanceof Date) return { [TAG]: "date", v: Number.isNaN(value.getTime()) ? "" : value.toISOString() };
    if (ArrayBuffer.isView(value)) return { [TAG]: "bytes", v: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("base64") };
    if (value instanceof ArrayBuffer) return { [TAG]: "bytes", v: Buffer.from(value).toString("base64") };
    if (value instanceof Error) {
      const fields: Record<string, unknown> = {};
      for (const key of Object.keys(value)) if (key !== "stack") fields[key] = encodeWire((value as unknown as Record<string, unknown>)[key], seen);
      return { [TAG]: "error", name: value.name, message: value.message, fields };
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) out[key] = encodeWire((value as Record<string, unknown>)[key], seen);
    return TAG in out ? { [TAG]: "obj", v: out } : out;
  } finally {
    seen.delete(value);
  }
}

/** What encodeWire made, as the value it was. An error comes back as an Error of its name, with its own fields. */
export function decodeWire(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(decodeWire);
  const tagged = value as Partial<Tagged> & Record<string, unknown>;
  if (typeof tagged.$ === "string") {
    switch (tagged.$) {
      case "u":
        return undefined;
      case "map":
        return new Map((Array.isArray(tagged.v) ? (tagged.v as unknown[]) : []).map((pair) => (Array.isArray(pair) ? [decodeWire(pair[0]), decodeWire(pair[1])] : [undefined, undefined])));
      case "set":
        return new Set((Array.isArray(tagged.v) ? (tagged.v as unknown[]) : []).map(decodeWire));
      case "date":
        return new Date(typeof tagged.v === "string" && tagged.v !== "" ? tagged.v : Number.NaN);
      case "bytes":
        return Buffer.from(typeof tagged.v === "string" ? tagged.v : "", "base64");
      case "big":
        return typeof tagged.v === "string" && /^-?\d+$/.test(tagged.v) ? BigInt(tagged.v) : undefined;
      case "num":
        return tagged.v === "NaN" ? Number.NaN : tagged.v === "Infinity" ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
      case "error": {
        const error = new Error(typeof tagged.message === "string" ? tagged.message : "");
        error.name = typeof tagged.name === "string" ? tagged.name : "Error";
        const fields = typeof tagged.fields === "object" && tagged.fields !== null ? (tagged.fields as Record<string, unknown>) : {};
        for (const key of Object.keys(fields)) if (key !== "__proto__" && key !== "constructor" && key !== "prototype") Object.defineProperty(error, key, { value: decodeWire(fields[key]), enumerable: true, writable: true, configurable: true });
        return error;
      }
      case "obj":
        return plainOf(typeof tagged.v === "object" && tagged.v !== null ? (tagged.v as Record<string, unknown>) : {});
      default:
        return plainOf(tagged);
    }
  }
  return plainOf(tagged);
}

/** An object's own keys, each decoded, on a fresh object: a key such as `__proto__` is an own property there, never a
 *  prototype. */
function plainOf(value: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) Object.defineProperty(out, key, { value: decodeWire(value[key]), enumerable: true, writable: true, configurable: true });
  return out;
}
