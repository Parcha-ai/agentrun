// The signed webhook: a trigger source pushed to the server. A POST to /v2/hooks/{trigger_id}, signed under the
// trigger's own secret, is a firing, keyed by the sender's id for it. How it is signed is one of the schemes in
// trigger-signatures.ts, `signature` naming the trigger's (default `standard`): the request is checked by the scheme
// whose signature header it carries, and one of another scheme than its trigger's is refused as any bad signature is.
// `accept` (trigger-accept.ts) takes only the events it names, and a trigger with it starts a run per event it takes.
// `conversation: true` makes each request an event in a sender's thread: its JSON body names the thread (`conversation`),
// whose first event starts a run and whose later ones are messages to it (triggers.ts converse).
import { invalid } from "./errors.js";
import { MIN_KEY_BYTES } from "./standard-webhooks.js";
import { ACCEPT_SCHEMA, acceptOf, acceptRefusal, type Rule } from "./trigger-accept.js";
import { closedSchema, type EventConversation, type Source, type TriggerAdapter, unknownSourceFields } from "./trigger-adapter.js";
import { DEFAULT_SCHEME, givenSecretOf, SCHEME_NAMES, SIGNATURE_SCHEMES, schemeOf } from "./trigger-signatures.js";
import { isObject } from "./validate.js";

/** The longest of a sender's words a payload's attrs keep (its event, its action). */
const ATTR_CHARS = 200;
/** A conversation's key, as a sender gives it: 1 to 256 letters, digits and `:._-` (`team:channel:thread`). */
export const CONVERSATION_KEY = /^[A-Za-z0-9:._-]{1,256}$/;
/** The body fields a conversation trigger reads itself; each other top-level field is named on the payload's tag. */
const CONVERSATION_FIELDS = ["conversation", "opens", "text"];
/** The most of a conversation body's other fields its payload's tag names, in the body's order. */
const BODY_ATTRS = 20;
/** A tag attribute's name (triggers.ts tagAttrs names no other). */
const ATTR_NAME = /^[a-z][a-z0-9_-]{0,31}$/;

/** What a conversation trigger's request body says: its conversation, what its run is told (`text`, when it gives one),
 *  and its other top-level fields of a short name and a string, number or boolean value, as payload attrs. A body that
 *  is not JSON, or names no conversation, is refused (422) naming the field. */
function conversationOf(doc: unknown): { conversation: EventConversation; text?: string; attrs: Record<string, string> } {
  const shape = "A conversation trigger's body is a JSON object: {conversation, opens?, text?}, `conversation` 1 to 256 of A-Z a-z 0-9 : . _ -.";
  if (!isObject(doc)) throw invalid([{ field: "conversation", reason: "missing", message: shape }]);
  const { conversation, opens, text } = doc;
  if (typeof conversation !== "string" || !CONVERSATION_KEY.test(conversation)) throw invalid([{ field: "conversation", reason: conversation === undefined ? "missing" : "invalid", message: shape }]);
  if (opens !== undefined && typeof opens !== "boolean") throw invalid([{ field: "opens", reason: "wrong_type", message: "opens is true (the event may start a run for a conversation that has none; the default) or false (it only reaches a run the conversation has)." }]);
  if (text !== undefined && typeof text !== "string") throw invalid([{ field: "text", reason: "wrong_type", message: "text is a string: what the run is told (absent, the whole body)." }]);
  const attrs: Record<string, string> = {};
  for (const [name, value] of Object.entries(doc)) {
    if (Object.keys(attrs).length >= BODY_ATTRS) break;
    if (CONVERSATION_FIELDS.includes(name) || !ATTR_NAME.test(name) || !["string", "number", "boolean"].includes(typeof value)) continue;
    attrs[name] = String(value).slice(0, ATTR_CHARS);
  }
  return { conversation: { key: conversation, opens: opens !== false }, ...(text !== undefined ? { text } : {}), attrs };
}

/** The scheme a trigger's source takes. */
const schemeName = (source: Source): string => (typeof source.signature === "string" ? source.signature : DEFAULT_SCHEME);

/** The source's own fields, checked: each issue through `bad`. Undefined when one does not read. */
function fieldsOf(value: Record<string, unknown>, bad: (field: string, reason: string, message: string) => void): Source | undefined {
  let failed = false;
  if (value.signature === "composio") {
    // Composio's events start runs through a Composio trigger, whose project subscription this server makes and keeps.
    failed = true;
    bad("signature", "not_an_option", `A webhook trigger takes no composio signature: make a Composio trigger instead, in the console's Triggers → New app trigger (source kind "composio"). signature is one of ${SCHEME_NAMES.join(", ")} (default ${DEFAULT_SCHEME}).`);
  } else if (value.signature !== undefined && !(SCHEME_NAMES as readonly unknown[]).includes(value.signature)) {
    failed = true;
    bad("signature", "not_an_option", `signature is one of ${SCHEME_NAMES.join(", ")} (default ${DEFAULT_SCHEME})`);
  }
  const accept = value.accept === undefined ? undefined : acceptOf(value.accept, (...args) => ((failed = true), bad(...args)));
  if (value.conversation !== undefined && typeof value.conversation !== "boolean") {
    failed = true;
    bad("conversation", "wrong_type", "conversation is true (each request is an event in a sender's thread: one run per thread) or false");
  }
  if (failed) return undefined;
  return { kind: "webhook", ...(value.signature !== undefined ? { signature: value.signature } : {}), ...(accept ? { accept } : {}), ...(value.conversation === true ? { conversation: true } : {}) };
}

const jsonOf = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
};

export const webhook: TriggerAdapter = {
  id: "webhook",
  label: "webhook trigger",
  delivery: "push",
  owner: false,
  settings: { scope: "trigger", fields: { secret: { mint: true, minBytes: MIN_KEY_BYTES } } },
  // A stream trigger's secret is the one Stream made: given with Set secret, never minted here.
  givenSecret: (source) => givenSecretOf(schemeName(source)),
  describe: `{kind: "webhook", signature?: ${SCHEME_NAMES.map((name) => `"${name}"`).join(" | ")}, accept?: [{event, actions?, where?}], conversation?: true}`,
  fires: "a signed request to /hooks/{trigger_id} (`webhook`) that its `accept` takes",
  firedBy: "`webhook`: a signed request to /hooks/{trigger_id}, its key from the trigger and what the request's signature covers: its `webhook-id` (`standard`), the SHA-256 of its body (`github`), or its body's `interaction_id` (`stream`).",
  schemas: [
    closedSchema(
      { kind: { const: "webhook" } },
      {
        signature: { enum: SCHEME_NAMES, default: DEFAULT_SCHEME, description: `How each request is signed; a request signed under another scheme is refused. ${SCHEME_NAMES.map((name) => SIGNATURE_SCHEMES[name].describe).join(" ")}` },
        accept: ACCEPT_SCHEMA,
        conversation: {
          type: "boolean", default: false,
          description: "Each request is an event in a sender's thread (a chat thread, a ticket): one run per thread. Its body is JSON: `conversation`, the thread's key (1 to 256 of A-Z a-z 0-9 `:._-`), `opens` (optional, default true) and `text` (optional: what the run is told, else the whole body); its other top-level fields of a string, number or boolean value are named on the payload's tag. A thread with no run, or whose run failed or was cancelled, starts one when `opens` is true; a later event in it is a message to that run, as POST /runs/{run_id}/messages sends one (a steer while it works, the answer to its question, a follow-up after it completed), from the trigger, never the owner. An event that reaches no run (`opens` false and no run for its thread) is a `skipped` firing, reason `no conversation`. A body with no valid `conversation` is 422 naming the field. Needs a `start_run` target; threads run at once, each its own run, `max_active_runs` bounding how many. A thread is kept 30 days after its last event, and a trigger keeps its 1,000 latest.",
        },
      },
    ),
  ],
  parse(value, _now, bad, issues) {
    issues.push(...unknownSourceFields(value, ["kind", "signature", "accept", "conversation"]));
    return fieldsOf(value, bad);
  },
  wellFormed: (source) => fieldsOf(source, () => {}) !== undefined,
  concurrent: (source) => source.accept !== undefined || source.conversation === true,
  conversation: (source) => source.conversation === true,
  push: {
    maxBodyBytes: 256 << 10,
    key: "secret",
    headers(headers, nowMs) {
      const asked = schemeOf(headers);
      return "refusal" in asked ? asked.refusal : asked.scheme.precheck(headers, nowMs);
    },
    verify(key, headers, body, nowMs, source) {
      const asked = schemeOf(headers, source && schemeName(source));
      if ("refusal" in asked) return asked.refusal;
      const refusal = asked.scheme.verify(key, headers, body, nowMs);
      // The trigger's scheme is checked after the signature, so a request of another scheme costs what any refusal does.
      return refusal ?? (source && schemeName(source) !== asked.name ? "other_scheme" : undefined);
    },
    // The request is the firing: its scheme's firing key keys it, and its body, whatever it holds, is what the run is
    // given, with its scheme, event, action and unsigned delivery id named on the payload's tag. A trigger with `accept` takes only the events it names.
    parse(headers, body, source) {
      const asked = schemeOf(headers, source && schemeName(source));
      if ("refusal" in asked) return [];
      const text = body.toString("utf8");
      const doc = jsonOf(text);
      const event = asked.scheme.eventOf(headers, doc);
      const action = isObject(doc) && typeof doc.action === "string" ? doc.action : undefined;
      const rules = source?.accept as Rule[] | undefined;
      const ignored = rules && acceptRefusal(rules, event, doc);
      // Its key is kept too: GitHub signs the body, not X-GitHub-Event, so the same body sent again under an event a rule
      // takes is the same delivery, not a new one.
      if (ignored) return { ignored, ...(event !== undefined ? { event: event.slice(0, ATTR_CHARS) } : {}), key: asked.scheme.firingKeyOf(headers, body) };
      const delivery = asked.scheme.deliveryIdOf?.(headers);
      // A conversation trigger's body names its thread, or the request is refused (422) naming the field: the sender is
      // who it says, and a retry of the same body changes nothing.
      const talk = source?.conversation === true ? conversationOf(doc) : undefined;
      const attrs = { ...talk?.attrs, scheme: asked.name, ...(event !== undefined ? { event: event.slice(0, ATTR_CHARS) } : {}), ...(action !== undefined ? { action: action.slice(0, ATTR_CHARS) } : {}), ...(delivery !== undefined ? { delivery: delivery.slice(0, ATTR_CHARS) } : {}), ...asked.scheme.attrsOf?.(doc) };
      return [{ key: asked.scheme.firingKeyOf(headers, body), text: talk?.text ?? text, attrs, ...(talk ? { conversation: talk.conversation } : {}) }];
    },
  },
};
