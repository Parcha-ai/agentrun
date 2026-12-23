// The keys a person may save on Settings → API Keys (tool-keys.ts' TOOL_KEYS reads the tool rows from here), and the
// words for one a tool needs that this server does not hold: where the person saves it is named first, then the
// variable to set where the server starts, since a key saved and then removed in Settings was never in the environment.
import { MODEL_KEYS } from "./model.js";

/** Firecrawl's key: web_search and web_fetch on it, the first provider their `auto` asks (tool-plane.ts DEFAULT_WEB_ORDER),
 *  and the name @parcha/agentrun-web's firecrawl provider reads. */
export const FIRECRAWL_KEY_ENV = "FIRECRAWL_API_KEY";

/** DeepSeek's key for web_search and web_fetch, the name @parcha/agentrun-web's deepseek provider reads. */
export const DEEPSEEK_SEARCH_KEY_ENV = "DEEPSEEK_SEARCH_API_KEY";

/** Each tool key a person may save, fixed here: its fields (BROWSERBASE_PROJECT_ID is no secret, and is kept the same
 *  way), and what it may unlock: tools by name, `<source>:*` every tool of a catalog source, and `decisions.<id>`, a
 *  workflow's decision provider. */
export const TOOL_KEY_ROWS = [
  // First: the web tools' own key, the one their `auto` asks before Parallel's.
  { id: "firecrawl", kind: "tool", label: "Firecrawl", fields: [FIRECRAWL_KEY_ENV], unlocks: ["web_search", "web_fetch"] },
  // DeepSeek's search and fetch: a row of its own, since DEEPSEEK_API_KEY, the model key, goes only to a run on its models.
  { id: "deepseek-search", kind: "tool", label: "DeepSeek Search & Fetch", fields: [DEEPSEEK_SEARCH_KEY_ENV], unlocks: ["web_search", "web_fetch"] },
  { id: "parallel", kind: "tool", label: "Parallel", fields: ["PARALLEL_API_KEY"], unlocks: ["web_fetch", "web_search", "decisions.parallel"] },
  // Every monid endpoint (`monid:<provider>/<endpoint>`, a provider's wildcard too): `<source>:*` unlocks a source's tools.
  { id: "monid", kind: "tool", label: "Monid", fields: ["MONID_API_KEY"], unlocks: ["monid:*"] },
  { id: "browserbase", kind: "tool", label: "Browserbase", fields: ["BROWSERBASE_API_KEY", "BROWSERBASE_PROJECT_ID"], unlocks: ["browser"] },
  // The browser's other vendor (tool-plane.ts BROWSER_KEYS): a run's browser is the one its plane picks.
  { id: "kernel", kind: "tool", label: "Kernel", fields: ["KERNEL_API_KEY"], unlocks: ["browser"] },
  // Jev's decision provider (decisions.ts' `jev`), on TypeSafe's key: a workflow's judges, as Parallel's key unlocks its.
  { id: "typesafe", kind: "tool", label: "TypeSafe (Jev)", fields: ["TYPESAFE_API_KEY"], unlocks: ["decisions.jev"] },
  // The fal tool's own account, on a server that names no model gateway (fal-gateway.ts falRouteOf): one that names a
  // gateway runs fal on each run's model key and never reads this one.
  { id: "fal", kind: "tool", label: "fal", fields: ["FAL_KEY"], unlocks: ["fal"] },
] as const;

/** Every key Settings → API Keys saves, tool keys and model keys alike (a saved model key reaches every run): its label
 *  and fields. */
const SAVABLE: readonly { label: string; fields: readonly string[] }[] = [
  ...TOOL_KEY_ROWS.map((row) => ({ label: row.label, fields: row.fields as readonly string[] })),
  ...MODEL_KEYS.map((row) => ({ label: row.label, fields: [row.field] as readonly string[] })),
];

const article = (label: string) => (/^[AEIOU]/i.test(label) ? "an" : "a");

/** What `vars` (the variables a tool needs that this server does not hold) are, as a person fixes them: each savable
 *  key's "a <Label> key: save one in Settings → API Keys (or set <VARS> where the server starts)", then any variable no
 *  key saves, to set where the server starts. */
export function keyNeeded(vars: readonly string[]): string {
  const left = [...vars];
  const parts: string[] = [];
  for (const row of SAVABLE) {
    const hit = row.fields.filter((field) => left.includes(field));
    if (!hit.length) continue;
    for (const field of hit) left.splice(left.indexOf(field), 1);
    parts.push(`${article(row.label)} ${row.label} key: save one in Settings → API Keys (or set ${hit.join(" and ")} where the server starts)`);
  }
  for (const name of left) parts.push(`${name}, set where the server starts`);
  return parts.join("; and ");
}
