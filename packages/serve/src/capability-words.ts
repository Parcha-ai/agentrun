// The capabilities document's words for whoever reads them. A remedy (save a key in Settings, set a variable where the
// server starts, the model gateway's address) is for someone who can change this server's keys: the owner the
// secret-writer verdict names (secret-writes.ts), or anyone on a server that serves no one else (serves-others.ts),
// where whoever reaches it is the person on the machine. Every other caller (each one on an API-only server, whose
// backend in front holds the keys) reads the same items, each still available or not, through an allowlist: of an
// item's own text fields (a string, or a list of strings), the facts listed here (its id, label, name, the enums it is
// picked by, its lists of models and harnesses) are kept, its words (a reason, a why) are made here from those facts,
// never from the operator's words, and any other text field is left out, so a field added later says nothing to such
// a caller until it is listed here. An item's other fields (booleans, numbers, objects) are facts, kept as they are.
// The operator's document is served as it is made.
// The schema fields that list the server's variables by name, and how its host holds them, are its setup too: such a
// caller reads `secrets` with its handoff alone (not its names, condition or limit). An API-only server's backend reads
// two of them with its token to do its work (switches: which MCP origins its token may save; composio_key_envs: which
// Composio project key a save names), so a caller that signed (an owner session, or a bearer the server takes) keeps
// those; an unsigned caller reads `switches` empty and `features.mcp_client.composio_key_envs` an empty list (present:
// a list the server leaves out says it takes no second key) (withoutServerNames). A `needs` or `missing` list (what an
// item lacks, by name) stays as it is for every caller.
import { callerSummaryOf } from "./tools.js";

/** Whether a caller reads the operator's remedy words: on a server that serves no one else, anyone; on one that serves
 *  others, only a caller who may write its secrets. */
export const readsRemedies = ({ servesOthers, writesSecrets }: { servesOthers: boolean; writesSecrets: boolean }): boolean => !servesOthers || writesSecrets;

/** What an unavailable item is, for a caller: offered here or not, and nothing of how the server would be set up. */
export const NOT_OFFERED = "not offered on this server";

type Json = Record<string, unknown>;
/** An item kind's text fields (a string, or a list of strings) as a caller reads them: `facts` kept, each of `words`
 *  made from the item (null or a sentence; a field the item does not have is not added), every other one left out. */
type Allowlist = { facts: readonly string[]; words?: Readonly<Record<string, (item: Json) => string | null>> };

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const objects = (value: unknown): Json[] | undefined => (Array.isArray(value) ? value.map((item) => (isObject(item) ? item : {})) : undefined);
const UNAVAILABLE = "unavailable: ";
/** A field the allowlist decides: a string, or a list that holds strings and nothing else. An empty list says nothing,
 *  whatever it would hold (free_models' objects, say), and is kept. */
const isText = (value: unknown): boolean => typeof value === "string" || (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string"));

/** `item` as a caller reads it under `list`. */
export function allowed(item: Json, list: Allowlist): Json {
  const out: Json = {};
  for (const [field, value] of Object.entries(item)) {
    const words = list.words?.[field];
    if (words) out[field] = words(item);
    else if (!isText(value) || list.facts.includes(field)) out[field] = value;
  }
  return out;
}

const HARNESS: Allowlist = {
  facts: ["id", "label", "default_model", "installs", "models", "ready_models", "needs"],
  words: { reason: (harness) => `${String(harness.label ?? harness.id)} ${harness.available === false ? "can't run" : "runs"} on this server.` },
};

const notAvailable = (tool: Json) => `${String(tool.name)} isn't available on this server.`;
/** A tool's map of each harness's resolution, `unavailable: ...` kept as such (the value a run reads back). */
const resolvesFor = (resolves: Json): Json => Object.fromEntries(Object.entries(resolves).map(([harness, value]) => [harness, typeof value === "string" && value.startsWith(UNAVAILABLE) ? `${UNAVAILABLE}${NOT_OFFERED}` : value]));
/** A tool's map of why each harness resolves as it does, in words made from what it resolves to there. */
const whyFor = (tool: Json, why: Json): Json => {
  const resolves = isObject(tool.resolves) ? tool.resolves : {};
  return Object.fromEntries(Object.keys(why).map((harness) => {
    const to = resolves[harness];
    if (typeof to !== "string") return [harness, `${String(tool.name)} on ${harness}.`];
    return [harness, to.startsWith(UNAVAILABLE) ? notAvailable(tool) : `${String(tool.name)} resolves to ${to} on this server.`];
  }));
};
const TOOL: Allowlist = {
  facts: ["name", "summary", "blurb", "effect", "permission", "default_permission", "ask_needs", "provider", "default_provider", "key", "harnesses", "permissions", "providers", "missing"],
  words: { reason: (tool) => (tool.available === false ? notAvailable(tool) : `${String(tool.name)} is available on this server.`) },
};
function toolFor(tool: Json): Json {
  const out = allowed(tool, TOOL);
  const caller = callerSummaryOf(String(tool.name));
  if (caller !== undefined && "summary" in out) out.summary = caller;
  if (isObject(tool.resolves)) out.resolves = resolvesFor(tool.resolves);
  if (isObject(tool.why)) out.why = whyFor(tool, tool.why);
  return out;
}

// A box's host_addresses (the Docker host's own addresses) are its setup's: left out, as any list the allowlist doesn't name.
const BOX: Allowlist = {
  facts: ["id", "state", "network"],
  words: {
    reason: (box) => `${String(box.id)} is ${box.available === false ? NOT_OFFERED : "offered on this server"}.`,
    network_reason: (box) => `${String(box.id)}'s network here is ${String(box.network ?? "unknown")}.`,
  },
};
const PLACES: Allowlist = { facts: ["modes", "allow"], words: { default_reason: () => "This server has no default box for a new agent: name its place." } };
function placesFor(places: Json): Json {
  const out = allowed(places, PLACES);
  const boxes = objects(places.boxes);
  return boxes ? { ...out, boxes: boxes.map((box) => allowed(box, BOX)) } : out;
}

// A decision provider's `note` (how this server reaches one that runs) is no fact a caller acts on: left out, as any
// string the list does not name.
const DECISION: Allowlist = { facts: ["id", "route", "models"], words: { reason: (offer) => `A decision node naming the provider "${String(offer.id)}" ${offer.available === false ? "can't run" : "runs"} on this server.` } };
/** A managed agent's learning on each run's own model key, in words. */
const ON_RUN_KEYS = "Managed agents learn on each run's own model key (`model_key`).";
/** Each kind of agent's learning (learning_model.kinds), in words made from its facts: served or not, ready or not, what
 *  it needs and on whose key. A kind not named here has no words. */
const KIND_WORDS: Readonly<Record<string, (kind: Json) => string | null>> = {
  managed: (kind) => (kind.ready === false ? "Managed agents' learning has no model on this server." : kind.model_key === "run" ? ON_RUN_KEYS : null),
  connected: (kind) => {
    const needsKey = kind.ready === false && kind.needs === "key";
    if (kind.served === false) return `Connected and SDK agents are not served here, so their background learning is not offered${needsKey ? ": tied to no run, it would need this server's own model key" : ""}.`;
    if (kind.ready !== false) return null;
    return needsKey ? "Connected and SDK agents' background learning is tied to no run, so it needs this server's own model key, which it does not hold." : "Connected and SDK agents' background learning has no model on this server.";
  },
};
/** Whether learning_model's top-level answer is managed agents' on their runs' keys: connected learning is not served. */
const onRunKeys = (learning: Json): boolean => {
  const kinds = isObject(learning.kinds) ? learning.kinds : {};
  return isObject(kinds.connected) && kinds.connected.served === false && isObject(kinds.managed) && kinds.managed.model_key === "run";
};
const LEARNING_MODEL: Allowlist = { facts: ["location", "model", "needs"], words: { reason: (learning) => (learning.ready === false ? "Learning has no model on this server." : onRunKeys(learning) ? ON_RUN_KEYS : null) } };
/** learning_model as a caller reads it: its own strings and each kind's through their allowlists. */
function learningModelFor(learning: Json): Json {
  const out = allowed(learning, LEARNING_MODEL);
  if (isObject(learning.kinds)) {
    out.kinds = Object.fromEntries(Object.entries(learning.kinds).map(([name, kind]) => [name, allowed(isObject(kind) ? kind : {}, { facts: ["model", "needs", "model_key"], words: { reason: KIND_WORDS[name] ?? (() => null) } })]));
  }
  return out;
}

/** `doc`, the capabilities document as the operator reads it, as a caller who can't change this server's keys reads
 *  it: the same items and facts, each item's strings through its allowlist, and the server's runner refusal in words
 *  that name nothing of its setup. */
export function withoutRemedies<T extends object>(doc: T): T {
  const caps = doc as unknown as Json;
  const out: Json = { ...caps };
  const harnesses = objects(caps.harnesses);
  if (harnesses) out.harnesses = harnesses.map((harness) => allowed(harness, HARNESS));
  if (isObject(caps.learning_model)) out.learning_model = learningModelFor(caps.learning_model);
  const tools = objects(caps.tools);
  if (tools) out.tools = tools.map(toolFor);
  if (isObject(caps.places)) out.places = placesFor(caps.places);
  const workflows = isObject(caps.workflows) ? caps.workflows : undefined;
  const decisions = workflows && isObject(workflows.decisions) ? workflows.decisions : undefined;
  const providers = decisions ? objects(decisions.providers) : undefined;
  if (workflows && decisions && providers) out.workflows = { ...workflows, decisions: { ...decisions, providers: providers.map((offer) => allowed(offer, DECISION)) } };
  if (typeof caps.runner_refused === "string") out.runner_refused = "No runner here can take a run now.";
  if (isObject(caps.secrets)) out.secrets = "handoff" in caps.secrets ? { handoff: caps.secrets.handoff } : {};
  return out as unknown as T;
}

/** `doc` (withoutRemedies' answer) for an unsigned caller: no switch named, and no Composio key variable. */
export function withoutServerNames<T extends object>(doc: T): T {
  const caps = doc as unknown as Json;
  const out: Json = { ...caps };
  if (isObject(caps.switches)) out.switches = {};
  const features = isObject(caps.features) ? caps.features : undefined;
  if (features && isObject(features.mcp_client) && "composio_key_envs" in features.mcp_client) out.features = { ...features, mcp_client: { ...features.mcp_client, composio_key_envs: [] } };
  return out as unknown as T;
}
