// The capabilities document's words for whoever reads them. A remedy (save a key in Settings, set a variable where the
// server starts, the model gateway's address) is for someone who can change this server's keys: the owner the
// secret-writer verdict names (secret-writes.ts), or anyone on a server that serves no one else (serves-others.ts),
// where whoever reaches it is the person on the machine. Every other caller (each one on an API-only server, whose
// backend in front holds the keys) reads the same facts, each item still available or not, with words that name no
// remedy, no variable and no address. The words are made here from each item's own facts (its id, label, name and
// whether it is available), never from the operator's words, so the operator's document is served as it is made.
// The schema fields that name what the server reads (secrets, switches, composio_key_envs, a `needs` or `missing`
// list) are not words, and stay as they are for every caller.
import { callerSummaryOf } from "./tools.js";

/** Whether a caller reads the operator's remedy words: on a server that serves no one else, anyone; on one that serves
 *  others, only a caller who may write its secrets. */
export const readsRemedies = ({ servesOthers, writesSecrets }: { servesOthers: boolean; writesSecrets: boolean }): boolean => !servesOthers || writesSecrets;

/** What an unavailable item is, for a caller: offered here or not, and nothing of how the server would be set up. */
export const NOT_OFFERED = "not offered on this server";

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const objects = (value: unknown): Json[] | undefined => (Array.isArray(value) ? value.map((item) => (isObject(item) ? item : {})) : undefined);
const UNAVAILABLE = "unavailable: ";

/** `entry` with `field` set to `words()` where it has that field and `words` gives any: a field the schema requires
 *  (learning_model.reason, null where learning is ready) is never left out. */
function reworded(entry: Json, field: string, words: () => string | undefined): Json {
  if (!(field in entry)) return entry;
  const said = words();
  return said === undefined ? entry : { ...entry, [field]: said };
}

const harnessWords = (harness: Json): Json =>
  reworded(harness, "reason", () => (harness.available === false ? `${String(harness.label ?? harness.id)} can't run on this server.` : undefined));

/** A tool's words: its reason and each harness's `why` an unavailable fact, `resolves` still `unavailable: ...` where it
 *  was (the value a run reads back), and its summary the tool's own caller line where it has one. */
function toolWords(tool: Json): Json {
  const name = String(tool.name);
  const notHere = `${name} isn't available on this server.`;
  let out = reworded(tool, "reason", () => (tool.available === false ? notHere : undefined));
  const caller = callerSummaryOf(name);
  if (caller !== undefined) out = { ...out, summary: caller };
  const resolves = isObject(tool.resolves) ? tool.resolves : undefined;
  if (resolves) {
    const unavailable = (harness: string) => typeof resolves[harness] === "string" && (resolves[harness] as string).startsWith(UNAVAILABLE);
    out = { ...out, resolves: Object.fromEntries(Object.entries(resolves).map(([harness, value]) => [harness, unavailable(harness) ? `${UNAVAILABLE}${NOT_OFFERED}` : value])) };
    if (isObject(tool.why)) out = { ...out, why: Object.fromEntries(Object.entries(tool.why).map(([harness, value]) => [harness, unavailable(harness) ? notHere : value])) };
  }
  return out;
}

/** A decision provider's words: why it can't run, and no note (optional) on how this server reaches one that does. */
function decisionWords(offer: Json): Json {
  const { note: _route, ...said } = reworded(offer, "reason", () => `A decision node naming the provider "${String(offer.id)}" can't run on this server.`);
  return said;
}

/** The places' words: each box offered here or not, and a default the caller names itself where there is none. */
function placeWords(places: Json): Json {
  const said = reworded(places, "default_reason", () => "This server has no default box for a new agent: name its place.");
  const boxes = objects(places.boxes);
  return boxes ? { ...said, boxes: boxes.map((box) => reworded(box, "reason", () => `${String(box.id)} is ${NOT_OFFERED}.`)) } : said;
}

/** `doc`, the capabilities document as the operator reads it, as a caller who can't change this server's keys reads
 *  it: the same items and facts, in words with no remedy, no variable and no address. */
export function withoutRemedies<T extends object>(doc: T): T {
  const caps = doc as unknown as Json;
  const out: Json = { ...caps };
  const harnesses = objects(caps.harnesses);
  if (harnesses) out.harnesses = harnesses.map(harnessWords);
  if (isObject(caps.learning_model)) out.learning_model = reworded(caps.learning_model, "reason", () => (caps.learning_model as Json).ready === false ? "Learning has no model on this server." : undefined);
  const tools = objects(caps.tools);
  if (tools) out.tools = tools.map(toolWords);
  if (isObject(caps.places)) out.places = placeWords(caps.places);
  const workflows = isObject(caps.workflows) ? caps.workflows : undefined;
  const decisions = workflows && isObject(workflows.decisions) ? workflows.decisions : undefined;
  const providers = decisions ? objects(decisions.providers) : undefined;
  if (workflows && decisions && providers) out.workflows = { ...workflows, decisions: { ...decisions, providers: providers.map(decisionWords) } };
  if (typeof caps.runner_refused === "string") out.runner_refused = "No runner here can take a run now.";
  return out as unknown as T;
}
