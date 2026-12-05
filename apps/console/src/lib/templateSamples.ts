import type { Client } from "./client";
import { bytes } from "./format";
import type { TemplateView } from "./v2";

// A template package's samples (agent.md's `samples`, served in GET /v2/templates): files a person runs its agent on,
// each with its run's input. A run on one sends each file as an upload, so it lands at inputs/<file>, where the input
// names it.

export type Sample = NonNullable<TemplateView["samples"]>[number];
/** A template's samples, by the template's id: what the run dialog offers. */
export type TemplateSamples = { template: string; list: Sample[] };
/** A sample file's bytes as a file to upload, by the template's id and the file's path in the package (`samples/<file>`). */
export type FetchSample = (template: string, path: string) => Promise<File>;

/** The file a sample names, read from GET /v2/templates/{template}/samples/{file}, named as it lands in the run. */
export const fetchSample: FetchSample = async (template, path) => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const r = await fetch(`/v2/templates/${encodeURIComponent(template)}/samples/${encodeURIComponent(name)}`, { credentials: "same-origin" });
  if (!r.ok) throw new Error(`${name} could not be read from the template (HTTP ${r.status}).`);
  const blob = await r.blob();
  return new File([blob], name, { type: blob.type || r.headers.get("content-type") || "" });
};

/** A sample in one line: its name, title, how many files and their size together. */
export const sampleLine = (s: Sample) => `${s.name}: ${s.title}, ${s.files.length} ${s.files.length === 1 ? "file" : "files"}, ${bytes(s.files.reduce((n, f) => n + f.size, 0))}`;

/** The samples of the template an agent was applied from, as the server serves the template now; none when it names
 *  no template, the template is gone, or the list can't be read. */
export async function samplesOf(v2: Pick<Client, "listTemplates">, template: string | undefined): Promise<TemplateSamples | undefined> {
  if (!template) return undefined;
  try {
    const t = (await v2.listTemplates()).templates.find((x) => x.id === template);
    return t?.samples?.length ? { template: t.id, list: t.samples } : undefined;
  } catch { return undefined; }
}

/** The input a sample runs on with its files' paths taken out of the list that holds them (`field`, the input's list of
 *  paths that names them all), so they go back in as each file is sent, in the order it was attached. */
export function sampleStart(s: Sample, fields: readonly string[]): { text: string; field: string } {
  const paths = s.files.map((f) => `inputs/${f.path.slice(f.path.lastIndexOf("/") + 1)}`);
  const input = s.input as Record<string, unknown>;
  const field = fields.find((f) => Array.isArray(input[f]) && paths.every((p) => (input[f] as unknown[]).includes(p))) ?? "";
  const rest = field ? { ...input, [field]: (input[field] as unknown[]).filter((x) => !paths.includes(x as string)) } : input;
  return { text: JSON.stringify(rest, null, 2), field };
}
