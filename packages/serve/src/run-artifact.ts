// A run's main artifact: the one deliverable a console shows first, a report or one of the run's files, named
// by what travels with the agent, never guessed from a file's name. An agentic agent's output schema names the field in
// `x-artifact` (built as `x-carried` is: a root keyword, checked at save); without it, its first Markdown field is the
// report. A workflow's terminal `artifact` node leaves its file at the output's `artifact`; a terminal report (a `report`
// node, or a prose artifact) is the run's final answer, read from its `report_markdown` whatever the output selects. A run
// with no schema is its answer, a report. The report's embedded run files (`![t](path)`) are
// the other deliverables, in the order it shows them. A path is checked by its shape here; whether the file is there is
// the run read's (store-view's `artifactFile`), the only read that opens the run's folder for it.
import { typeOf } from "./file-types.js";

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The output-schema annotation naming the field that holds the run's main artifact: a Markdown string
 *  (`contentMediaType: text/markdown`), the report itself, or any other string, the path of one of the run's files. The
 *  field is a root property, or one under object properties named with dots (`film.path`); never inside an array. */
export const X_ARTIFACT = "x-artifact";

/** What a console renders a main artifact as. A closed set: a new kind is a change to the schema, never a new value. */
export const ARTIFACT_KINDS = ["report", "html", "video", "audio", "image", "pdf", "slides", "file"] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

/** Why a declared main artifact is not shown: the field it names is empty (`unset`), its path leaves the run's folder or is
 *  no relative path (`outside_workspace`), it is one of the files the run was handed (`input_file`), or the run's folder
 *  has no file there (`missing`, said only by a read that looked). */
export const ARTIFACT_PROBLEMS = ["unset", "outside_workspace", "input_file", "missing"] as const;
export type ArtifactProblem = { readonly code: (typeof ARTIFACT_PROBLEMS)[number]; readonly field: string; readonly path: string | null };

export type MainArtifact = {
  readonly kind: ArtifactKind;
  /** The run file, relative to the run's folder; absent for a report held as text. */
  readonly path?: string;
  /** Its served type (file-types.ts), when the table knows its extension. */
  readonly content_type?: string;
  /** Its size, on a read that looked at the run's folder (the run's own read). */
  readonly size_bytes?: number;
  /** Where it came from: the output field it is in, `final_answer`, or `artifact` (a workflow's artifact node). */
  readonly field: string;
  /** Its schema field's title, else the file's name; absent for an untitled report. */
  readonly title?: string;
};

export type RunArtifact = { readonly main: MainArtifact | null; readonly embeds: readonly string[]; readonly problem: ArtifactProblem | null };

const MARKDOWN = "text/markdown";
/** The folder a run's handed files sit in (inputs-dir.ts): never a deliverable. */
const INPUTS = /^(inputs|input_files)\//i;
const SLIDES = /\.(pptx|ppt|key|odp)$/i;

/** A property's schema allows a string: `type: "string"` or a list holding it. */
const stringTyped = (shape: unknown): boolean => isObject(shape) && (shape.type === "string" || (Array.isArray(shape.type) && shape.type.includes("string")));
const markdownTyped = (shape: unknown): boolean => isObject(shape) && shape.contentMediaType === MARKDOWN;

/** The steps from the root to field `named`: the root property of that very name, else its dotted parts. */
const stepsOf = (properties: Record<string, unknown>, named: string): string[] => (Object.hasOwn(properties, named) ? [named] : named.split("."));

/** The schema of field `named` (artifactProblem's grammar): undefined when an object property on the way has none. */
function shapeAt(schema: Record<string, unknown>, named: string): unknown {
  let shape: unknown = schema;
  for (const step of stepsOf(isObject(schema.properties) ? schema.properties : {}, named)) {
    const properties = isObject(shape) && isObject(shape.properties) ? shape.properties : undefined;
    if (properties === undefined || !Object.hasOwn(properties, step)) return undefined;
    shape = properties[step];
  }
  return shape;
}

/** The value of field `named` in `output`, read as shapeAt reads the schema. */
function valueAt(output: Record<string, unknown>, schema: Record<string, unknown>, named: string): unknown {
  let value: unknown = output;
  for (const step of stepsOf(isObject(schema.properties) ? schema.properties : {}, named)) value = isObject(value) ? value[step] : undefined;
  return value;
}

/** Why `schema`'s `x-artifact` is not the name of one string property (at the root, or under object properties, with
 *  dots: `film.path`); undefined when it is, or absent. */
export function artifactProblem(schema: Record<string, unknown>): string | undefined {
  const named = schema[X_ARTIFACT];
  if (named === undefined) return undefined;
  if (typeof named !== "string" || named === "") return "is the name of one of the output's properties (film.path for one under film)";
  const shape = shapeAt(schema, named);
  if (shape === undefined) return `names ${JSON.stringify(named)}, which the schema's properties have no field for`;
  return stringTyped(shape) ? undefined : `names ${JSON.stringify(named)}, which is not a string: it holds a report's Markdown or a run file's path`;
}

/** The kind a run file at `path` renders as, by its extension. */
export function artifactKindOf(path: string): ArtifactKind {
  if (SLIDES.test(path)) return "slides";
  const type = typeOf(path);
  if (type === undefined) return "file";
  if (type.startsWith(MARKDOWN)) return "report";
  if (type.startsWith("text/html")) return "html";
  if (type === "application/pdf") return "pdf";
  const top = type.split("/")[0];
  return top === "video" || top === "audio" || top === "image" ? top : "file";
}

/** `raw` as a path in the run's folder, taken literally (a file may be named `100%.png`): relative, `./` dropped, no
 *  `..`, no scheme, no backslash; undefined when it isn't one. */
export function runFilePath(raw: string): string | undefined {
  const path = raw.trim().replace(/^(\.\/)+/, "");
  if (path === "" || path.startsWith("/") || path.includes("\\") || /^[a-z][a-z0-9+.-]*:/i.test(path) || path.startsWith("#")) return undefined;
  const parts = path.split("/");
  return parts.some((part) => part === ".." || part === "." || part === "") ? undefined : path;
}

/** `markdown` with its code (fenced blocks and inline spans) blanked: an image written inside code is shown as text,
 *  never drawn. */
function withoutCode(markdown: string): string {
  let fence: string | undefined;
  const lines = markdown.split("\n").map((line) => {
    const opens = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence !== undefined) {
      if (opens && opens[1]![0] === fence[0] && opens[1]!.length >= fence.length && /^ {0,3}(`+|~+)\s*$/.test(line)) fence = undefined;
      return "";
    }
    if (opens) {
      fence = opens[1]!;
      return "";
    }
    return line;
  });
  return lines.join("\n").replace(/(`+)(?:(?!\1)[^])*?\1/g, "");
}

/** The destination of a Markdown link that starts at `text[at]` (just past its `(`), as CommonMark reads one: `<...>`,
 *  or a run without spaces whose parentheses balance, its backslash escapes undone. Undefined when there is none. */
function destinationAt(text: string, at: number): string | undefined {
  let i = at;
  while (text[i] === " " || text[i] === "\t" || text[i] === "\n") i++;
  let dest = "";
  if (text[i] === "<") {
    for (i++; i < text.length && text[i] !== ">" && text[i] !== "\n"; i++) dest += text[i] === "\\" && i + 1 < text.length ? text[++i] : text[i];
    return text[i] === ">" ? dest : undefined;
  }
  let depth = 0;
  for (; i < text.length; i++) {
    const c = text[i]!;
    if (c === "\\" && i + 1 < text.length && /[!-/:-@[-`{-~]/.test(text[i + 1]!)) dest += text[++i];
    else if (/\s/.test(c)) break;
    else if (c === "(") depth++, (dest += c);
    else if (c === ")") {
      if (depth === 0) break;
      depth--, (dest += c);
    } else dest += c;
  }
  return dest === "" || depth !== 0 ? undefined : dest;
}

/** A Markdown destination as a run file's path: percent-escapes decoded (a link's `report%202026.md` is the file
 *  `report 2026.md`), then read as runFilePath reads a path. */
function markdownPath(raw: string): string | undefined {
  try {
    return runFilePath(decodeURI(raw));
  } catch {
    return undefined;
  }
}

/** The run files `markdown` shows as images (`![title](path)`), in order, each once: one written inside code, a link,
 *  a URL or a path outside the run's folder is not one. */
export function embedsOf(markdown: string): string[] {
  const text = withoutCode(markdown);
  const found: string[] = [];
  for (const match of text.matchAll(/!\[(?:[^\]\\\n]|\\.)*\]\(/g)) {
    const raw = destinationAt(text, match.index! + match[0].length);
    const path = raw === undefined ? undefined : markdownPath(raw);
    if (path !== undefined && !INPUTS.test(path) && !found.includes(path)) found.push(path);
  }
  return found;
}

/** The main artifact of a run whose report is `text` (from `field`), titled `title`. */
const report = (field: string, title: unknown): MainArtifact => ({ kind: "report", field, ...(typeof title === "string" && title !== "" ? { title } : {}) });

/** The main artifact at run file `raw`, named by `field` (its schema's `title`, else the file's name): null with a problem
 *  when the value is no path in the run's own folder. */
function fileArtifact(raw: unknown, field: string, title: unknown): { main: MainArtifact | null; problem: ArtifactProblem | null } {
  if (typeof raw !== "string" || raw.trim() === "") return { main: null, problem: { code: "unset", field, path: null } };
  const path = runFilePath(raw);
  if (path === undefined) return { main: null, problem: { code: "outside_workspace", field, path: raw } };
  if (INPUTS.test(path)) return { main: null, problem: { code: "input_file", field, path } };
  const type = typeOf(path);
  const named = typeof title === "string" && title !== "" ? title : path.split("/").pop()!;
  return { main: { kind: artifactKindOf(path), path, ...(type ? { content_type: type } : {}), field, title: named }, problem: null };
}

/** What a completed run's result shows first. `schema` is its revision's output schema (an agentic run's; undefined for
 *  none and for a workflow), `output` its result's output, `finalAnswer` its answer as served, `selects` a workflow's
 *  `output.path` (the state its output is). */
export function runArtifactOf(run: { readonly kind: "agentic" | "workflow"; readonly schema: unknown; readonly output: unknown; readonly finalAnswer: string | null; readonly selects?: string }): RunArtifact {
  const { kind, schema, output, finalAnswer, selects } = run;
  if (kind === "workflow") {
    if (finalAnswer) return { main: report("final_answer", undefined), embeds: embedsOf(finalAnswer), problem: null };
    const out = isObject(output) ? output : {};
    const text = typeof out.report_markdown === "string" ? out.report_markdown : undefined;
    const embeds = text ? embedsOf(text) : [];
    // The terminal artifact node's `{path, filename, type}`: the output itself when the workflow's output selects it
    // (`output.path: "artifact"`), else the state's `artifact`. Never read from fields that merely look like one.
    const [declared, field] = selects === "artifact" ? (typeof out.path === "string" ? [out, "output"] : [undefined, ""])
      : selects === undefined && isObject(out.artifact) && typeof out.artifact.path === "string" ? [out.artifact, "artifact"] : [undefined, ""];
    if (declared !== undefined) {
      // A prose artifact (markdown, report) the DSL renders as a report node: its text is report_markdown.
      if (text !== undefined && (declared.type === "markdown" || declared.type === "report")) return { main: report("report_markdown", undefined), embeds, problem: null };
      const { main, problem } = fileArtifact(declared.path, field, declared.filename);
      return { main, embeds, problem };
    }
    return { main: text !== undefined ? report("report_markdown", undefined) : null, embeds, problem: null };
  }
  if (!isObject(schema)) {
    // No schema: the answer is the report.
    return finalAnswer ? { main: report("final_answer", undefined), embeds: embedsOf(finalAnswer), problem: null } : { main: null, embeds: [], problem: null };
  }
  const properties = isObject(schema.properties) ? schema.properties : {};
  const out = isObject(output) ? output : {};
  // The report the run's other deliverables are embedded in: the named field when it is Markdown, else the first
  // Markdown field.
  const named = typeof schema[X_ARTIFACT] === "string" && artifactProblem(schema) === undefined ? (schema[X_ARTIFACT] as string) : undefined;
  const markdownField = named !== undefined && markdownTyped(shapeAt(schema, named)) ? named : Object.keys(properties).find((name) => markdownTyped(properties[name]));
  const markdownText = markdownField === undefined ? undefined : valueAt(out, schema, markdownField);
  const text = typeof markdownText === "string" ? markdownText : undefined;
  const embeds = text ? embedsOf(text) : [];
  const title = (name: string) => { const shape = shapeAt(schema, name); return isObject(shape) ? shape.title : undefined; };
  if (named !== undefined && named !== markdownField) {
    const { main, problem } = fileArtifact(valueAt(out, schema, named), named, title(named));
    return { main, embeds, problem };
  }
  if (markdownField !== undefined && text !== undefined && text.trim() !== "") return { main: report(markdownField, title(markdownField)), embeds, problem: null };
  // The named report is empty: said, never another field shown in its place.
  if (named !== undefined) return { main: null, embeds, problem: { code: "unset", field: named, path: null } };
  return { main: null, embeds, problem: null };
}

/** `artifact` as a read that looked at the run's folder serves it: its main file's size when `stat` finds a file there,
 *  no main and `missing` when it looked and found none (or the folder refused the path: a link out of it). A look that
 *  failed (the folder unreadable, its disk's service down) proves nothing gone: the declaration is kept, with no size. A report held as text, or none, is as it was. */
export async function withArtifactFile(artifact: RunArtifact, stat: (path: string) => Promise<{ readonly kind: string; readonly size: number } | undefined>): Promise<RunArtifact> {
  const path = artifact.main?.path;
  if (path === undefined) return artifact;
  let found: { readonly kind: string; readonly size: number } | undefined;
  try {
    found = await stat(path);
  } catch (error) {
    // The folder's own refusal of the path (a link out of it, or nothing there) is an answer: no file of the run's.
    // Anything else (unavailable, timed out) is no answer at all.
    const code = (error as { code?: unknown } | null)?.code;
    if (code !== "ESCAPE" && code !== "NOT_FOUND") return artifact;
  }
  if (found?.kind === "file") return { ...artifact, main: { ...artifact.main!, size_bytes: found.size } };
  return { main: null, embeds: artifact.embeds, problem: { code: "missing", field: artifact.main!.field, path } };
}
