// A model provider that refuses the run's key (401) says so in a person's words, naming the key and where to set it,
// in place of the provider's raw answer as each harness passes it on. Formed where a run's error is (runs.ts), so it
// holds on every harness. Only the shapes the harnesses give count (STATUS, a 401); a 401 anywhere else in an error (a
// count, a file name, a duration, another service's status) is no refused key, and the error is left as it is.
import { DEFAULT_HARNESS } from "./harness.js";
import { harnessOf } from "./harness-table.js";
import { hostModel, MODEL_KEYS, MODEL_PROVIDER } from "./model.js";
import { modelWire, openRouterOnly, WIRES } from "./provider.js";
import { savedGatewayIn } from "./model-gateway.js";
import { redacted } from "./redact/answer.js";

// Of redact/answer.ts.
export { cutPasses, redactionWindow, redacted, redactedRead, readCost, answerPasses, redactedAnswer, withholdsPart, redactedCall, withheldWhole, withheldRead, tailStart, heldNumber, redactedOutput, redactedOutputWhole, redactedLive, type CutRead } from "./redact/answer.js";

/** The key a run's model requests carry, and who reads it: a provider's (saved in Settings → Model keys, or set where
 *  AgentRun starts), or serve's gateway's (set where AgentRun starts only). */
export type RunKey = { who: string; field: string; saved: boolean; where?: string };

const row = (id: string): RunKey | undefined => {
  const found = MODEL_KEYS.find((r) => r.id === id);
  return found && { who: found.label, field: found.field, saved: true };
};

/** The key `harness`'s run of model `ref` (the revision's; none, this host's default for the harness) sends, by the route
 *  its wire takes (provider.ts; pi's, model.ts); undefined where it is not a model key this server names. */
export function runKeyOf(env: NodeJS.ProcessEnv, harness: string = DEFAULT_HARNESS, ref?: string): RunKey | undefined {
  const named = ref ?? hostModel(env, "default", harness);
  const provider = named?.includes("/") ? named.slice(0, named.indexOf("/")) : undefined;
  // A gateway saved in the console (model-gateway.ts) is fixed there, never where AgentRun starts.
  const gateway: RunKey = savedGatewayIn(env) ? { who: "The model gateway saved in Settings → Model keys", field: "its key", saved: true, where: "enter its key again in Settings → Model keys → Use a model gateway, and test it there." } : { who: "The gateway at AGENT_MODEL_BASE_URL", field: "AGENT_MODEL_API_KEY", saved: false };
  const wire = harnessOf(env, harness)?.facts?.wire;
  // A harness billed to its own plan (Cursor's) runs on no model key of this server's.
  if (wire && !modelWire(wire)) return undefined;
  // Serve's gateway takes every request of the wire it serves, pi's too; a wire it does not serve never goes there.
  if (env.AGENT_MODEL_BASE_URL && (!wire || WIRES[wire].gateway)) return gateway;
  // claude-agent's default behind the gateway is the gateway's Claude model (model.ts gatewayClaudeModel), on the
  // gateway's key: named by its prefix, or the default where nothing else names one (no key of its own held).
  if (env.AGENT_MODEL_BASE_URL && wire === "anthropic-messages" && (provider === MODEL_PROVIDER || (named === undefined && env.AGENT_MODEL))) return gateway;
  if (wire) return row(provider === "openrouter" || openRouterOnly(wire, env) ? "openrouter" : WIRES[wire].vendor);
  return provider === undefined ? undefined : row(provider);
}

/** The provider's own words after its 401: the message of the JSON it answered, else the text, its status word and any
 *  `url:` tail cut; its first sentence only, at most 200 characters. */
function detailOf(rest: string): string {
  const brace = rest.indexOf("{");
  if (brace >= 0) {
    try {
      const body = JSON.parse(rest.slice(brace, rest.lastIndexOf("}") + 1)) as { error?: { message?: unknown } | string; message?: unknown };
      const said = typeof body.error === "object" ? body.error?.message : body.error ?? body.message;
      if (typeof said === "string") rest = said;
    } catch {
      rest = rest.slice(0, brace);
    }
  }
  const text = rest.replace(/^[\s:.-]*(unauthorized\b)?[\s:.-]*/i, "").replace(/,?\s*url:.*$/is, "").trim();
  return (text.split(/(?<=[.!?])\s/)[0] ?? "").slice(0, 200).replace(/[.\s]+$/, "");
}

/** A provider's HTTP status as each harness puts it, at the start of the run's error (a 401 shown here):
 *  - pi-ai: `401: <body>` (its OpenAI-shaped APIs, OpenRouter's chat completions among them), `401 <body>` (Anthropic's
 *    SDK), or `<provider> API error (401): <body>` (its Responses API, serve's gateway's `agent-model API error (401): …`);
 *  - the Claude CLI, named by its adapter: `claude-agent: Failed to authenticate. API Error: 401 <message>`;
 *  - the Codex binary, named by its adapter: `codex: unexpected status 401 Unauthorized: <message>, url: …`, or, its tries
 *    used up, `exceeded retry limit, last status: 429 Too Many Requests. Try again later. …`, whose advice is Codex's own,
 *    so the match takes it in;
 *  - the model proxy's own words for a provider's refusal of the request's model (the kernel's modelRefusedWords), which
 *    a CLI harness's turn ends on, named by its adapter: `claude-agent: the model provider does not serve <model> (HTTP
 *    404): name a model it serves`. These are AgentRun's words, never the provider's, so its status is read from them.
 *  The match ends at the status, and the provider's words follow it. */
const STATUS = /^(?:(\d{3})\b|[^:\n]*\berror \((\d{3})\)|(?:claude-agent: )?(?:Failed to authenticate\. )?API Error: (\d{3})\b|(?:codex: )?unexpected status (\d{3})\b|(?:codex: )?exceeded retry limit, last status: (\d{3})\b(?:[^.\n]*\. Try again later\. If this keeps happening, check your provider's rate limits\.)?|(?:[a-z][\w-]*: )?the model provider does not serve [^\n]+? \(HTTP (\d{3})\))/;

/** The failure status (4xx, 5xx) a model request failed with (its provider's, or a gateway's in front of it), read from its harness's envelope at the start of `text`, a run's
 *  error (STATUS), never from the provider's words; undefined when there is none. With its match's length. */
function statusAt(text: string): { status: number; end: number } | undefined {
  const at = STATUS.exec(text);
  const status = Number(at?.slice(1).find(Boolean));
  return at && status >= 400 && status <= 599 ? { status, end: at[0].length } : undefined;
}

/** The failure status a model request failed with, as `text`, a run's error, starts with it (statusAt); undefined when none. */
export const providerStatus = (text: string | undefined): number | undefined => (text ? statusAt(text)?.status : undefined);

/** `text`, a run's error, in a person's words when it is a provider's 401 for `key` (STATUS), with no value of
 *  `secrets` in it; undefined when it is not one. */
export function keyRefusal(text: string | undefined, key: RunKey | undefined, secrets: readonly string[] = []): string | undefined {
  if (!text || !key) return undefined;
  // Every held key's value out of the whole text first: cut afterwards, a key the provider echoed across the cut would
  // keep its start in the words.
  const said = redacted(text, secrets);
  const at = statusAt(said);
  if (at?.status !== 401) return undefined;
  const detail = detailOf(said.slice(at.end));
  const where = key.where ?? (key.saved ? "set it where AgentRun starts, or save it in Settings → Model keys." : "set it where AgentRun starts.");
  return `${key.who} refused ${key.field} (401${detail ? `: ${detail}` : ""}): ${where}`;
}

/** Codex's errors end on the address it sent the request to (", url: " and then serve's own loopback model proxy, with
 *  its port and /v1/responses); any loopback address in a run's error is the host's, never a person's. Only a loopback
 *  host itself: a host name that only starts with a loopback name goes on past it, is a public host, and keeps its
 *  address. Every pattern is tried at one place or advances past what it read, so a rewrite takes time in proportion to
 *  the text. */
const LOOPBACK_TAIL = /^url:\s*https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?![\w.-])(:\d+)?\S*\s*$/i; // key-gate: loopback-rule strips the loopback proxy address codex prints
/** A loopback host, by any of its names. */
const LOOPBACK_HOST = String.raw`(?:127\.0\.0\.1|localhost|\[::1\])`; // key-gate: loopback-rule the loopback host names every address pattern below shares
/** What ends an address's path: a space, a quote, a backslash (a JSON string's escape), a closing mark, the text's end, or
 *  a full stop followed by one of those (a sentence's, which stays). */
const STOP = String.raw`[\s,;:)\x22\x27\]\\]`;
const PATH = String.raw`[^\s,;:)\x22\x27\]\\]*?(?=${STOP}|\.(?:${STOP}|$)|$)`;
/** One with a scheme, its port and its path. */
const LOOPBACK = new RegExp(String.raw`https?:\/\/${LOOPBACK_HOST}(?![\w.-])(?::\d+)?${PATH}`, "gi"); // key-gate: loopback-rule replaces any loopback address with a scheme
/** A bare one: its port, then its path when one follows. A port followed by a letter, a digit, a dash or a full stop
 *  that ends no sentence names no address of the host's, so it is kept. */
const LOOPBACK_BARE = new RegExp(String.raw`(?<![\w.\/-])${LOOPBACK_HOST}:\d+(?:\/${PATH})?(?![\w-])(?!\.(?!${STOP}|$))`, "gi"); // key-gate: loopback-rule replaces a bare loopback address with its port, a refused connection to the proxy

/** Claude Code's closing advice on a failed request, naming the address it was given for the model, when that is a
 *  loopback one: the runner's own proxy, which a reader can do nothing about. */
const LOOPBACK_ADVICE = new RegExp(String.raw` ?If it persists, check your inference gateway \((?:https?:\/\/)?${LOOPBACK_HOST}(?::\d+)?(?:\/[^\s()]*)?\)\.`, "gi"); // key-gate: loopback-rule drops the advice that names a loopback address

/** `text` with each loopback address in it, with a scheme or bare with its port, its path with it, as "a local address",
 *  and nothing else of it changed: a sentence's full stop, a label before it, its line's end and a JSON string's quotes
 *  stay. What a learning text is served through (learning.ts secretsShown), and what withoutLoopback ends with. */
export function withoutLoopbackAddresses(text: string): string {
  return text.replace(LOOPBACK, "a local address").replace(LOOPBACK_BARE, "a local address");
}

/** `text`, a run's error, with no loopback address in it: Codex's `url:` tail goes (tried at the last "url:" only), so
 *  does Claude Code's advice that names one (LOOPBACK_ADVICE), and any other address alone becomes "a local address"
 *  (withoutLoopbackAddresses). */
export function withoutLoopback(text: string): string {
  let at = -1;
  for (const found of text.matchAll(/url:/gi)) at = found.index;
  let out = text;
  if (at >= 0 && LOOPBACK_TAIL.test(text.slice(at))) {
    out = text.slice(0, at).trimEnd();
    if (out.endsWith(",")) out = out.slice(0, -1);
  }
  return withoutLoopbackAddresses(out.replace(LOOPBACK_ADVICE, ""));
}

/** `value` with each string in it, however deep, through `cut`: what a run error's details hold is served and kept as its
 *  message is (runs.ts). */
export function cutStrings(value: unknown, cut: (text: string) => string): unknown {
  if (typeof value === "string") return cut(value);
  if (Array.isArray(value)) return value.map((item) => cutStrings(item, cut));
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cutStrings(item, cut)]));
  return value;
}
