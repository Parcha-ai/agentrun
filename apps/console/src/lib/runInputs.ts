import { derefIn, type Schema } from "./runStart";

/** The run's opening message's file in its inputs/, never an upload's (packages/serve uploads.ts MESSAGE_FILE). */
const MESSAGE_FILE = "message.md";
/** The longest name, in UTF-8 bytes, a suffixed name is cut to (packages/serve uploads.ts NAME_MAX). */
const NAME_MAX = 255;
const utf8 = new TextEncoder();

/** `name` with its `n`th suffix (`notes-2.txt`), as the server words one (packages/serve uploads.ts suffixed). */
function suffixed(name: string, n: number): string {
  if (n === 1) return name;
  const dot = name.lastIndexOf(".");
  let stem = [...(dot > 0 ? name.slice(0, dot) : name)];
  let ext = [...(dot > 0 ? name.slice(dot) : "")];
  const fits = () => utf8.encode(`${stem.join("")}-${n}${ext.join("")}`).length <= NAME_MAX;
  while (!fits() && stem.length > 1) stem = stem.slice(0, -1);
  while (!fits() && ext.length > 0) ext = ext.slice(0, -1);
  return `${stem.join("")}-${n}${ext.join("")}`;
}

/** Where a run finds the files it names, in the order it names them (`paths`, each upload's own path): `inputs/<path>`,
 *  a name taken already (an earlier file's, a file where another's folder goes, or `message.md`, the run's message's)
 *  given the next free suffix (`notes-2.txt`, `docs-2/`). The server places them so at the run's claim (packages/serve
 *  uploads.ts copyFilesInto), into an inputs/ that holds nothing else yet. */
export function placedPaths(paths: readonly string[]): string[] {
  const folders = new Map<string, Map<string, "file" | "dir">>([["inputs", new Map([[MESSAGE_FILE, "file"]])]]);
  const free = (dir: string, name: string, kind: "file" | "dir"): string => {
    let names = folders.get(dir);
    if (!names) folders.set(dir, (names = new Map()));
    for (let n = 1; ; n++) {
      const candidate = suffixed(name, n);
      const there = names.get(candidate);
      if (there === undefined) { names.set(candidate, kind); return candidate; }
      if (kind === "dir" && there === "dir") return candidate;
    }
  };
  return paths.map((path) => {
    const segments = path.split("/");
    let dir = "inputs";
    for (const segment of segments.slice(0, -1)) dir = `${dir}/${free(dir, segment, "dir")}`;
    return `${dir}/${free(dir, segments.at(-1)!, "file")}`;
  });
}

/** The fields of a workflow's input that can hold its files' paths: each property of its input schema that is a list
 *  of strings, in the schema's order. Empty when the workflow names no input schema, or none of its fields is one. */
export function pathFields(workflow: unknown): string[] {
  const w = workflow as { input?: { schemaId?: string }; schemas?: Record<string, Schema> } | null;
  const schemas = w?.schemas ?? {};
  const declared = w?.input?.schemaId && Object.hasOwn(schemas, w.input.schemaId) ? schemas[w.input.schemaId] : undefined;
  if (!declared) return [];
  const deref = derefIn(declared, schemas);
  const schema = deref(declared);
  const is = (s: Schema | undefined, t: string) => (Array.isArray(s?.type) ? s.type.includes(t) : s?.type === t);
  return Object.entries(schema?.properties ?? {}).filter(([, p]) => { const d = deref(p); return is(d, "array") && is(deref(d?.items), "string"); }).map(([name]) => name);
}

/** `text`, a run's input as JSON, with `field` holding the attached files' paths: the paths it held before (`before`,
 *  put there by an earlier call) taken out, what else the person put in it kept, and `after` added at its end. `field`
 *  "" takes `before` out of nothing and adds nothing. Null when `text` is not a JSON object, so it is left as typed.
 *  Text whose value would not change, or no paths for a field that holds no list (absent, null), comes back as it was,
 *  its own layout kept. */
export function withPaths(text: string, field: string, before: readonly string[], after: readonly string[]): string | null {
  if (!field) return text;
  let input: unknown;
  try { input = JSON.parse(text); } catch { return null; }
  if (input === null || typeof input !== "object" || Array.isArray(input)) return null;
  const obj = input as Record<string, unknown>;
  const was = obj[field];
  // Nothing to put in a field that holds no list (absent, null): it stays as it was.
  if (!Array.isArray(was) && after.length === 0) return text;
  const kept = Array.isArray(was) ? was.filter((x) => typeof x !== "string" || !before.includes(x)) : [];
  const next = [...kept, ...after];
  if (Array.isArray(was) && was.length === next.length && was.every((x, i) => x === next[i])) return text;
  return JSON.stringify({ ...obj, [field]: next }, null, 2);
}

/** The paths in `field` of a workflow's example input (`example`, as JSON) that stand for files a run would attach
 *  (`inputs/...`): placeholders for the person's own files, so attached files go in their place. Other entries (a URL,
 *  anything not a string) are the person's to keep. Empty when the example is not a JSON object or `field` holds no list. */
export function placeholderPaths(example: string | undefined, field: string): string[] {
  if (!example || !field) return [];
  let input: unknown;
  try { input = JSON.parse(example); } catch { return []; }
  const list = input !== null && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>)[field] : undefined;
  return Array.isArray(list) ? list.filter((x): x is string => typeof x === "string" && x.startsWith("inputs/")) : [];
}
