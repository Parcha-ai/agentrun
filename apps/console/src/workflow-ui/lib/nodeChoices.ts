// The fields of a node whose value is one of a known set, and that set: a decision node's provider among the server's
// decision providers, a model node's tier with the model it runs on here. Each set comes from what the host hands on
// of the server's capabilities; a field with no such set, or a host that hands on none, keeps its plain input.

import type { NodeField } from "./nodeFields";

/** What the form reads of the server's GET /v2/capabilities answer. The console's `Capabilities` (lib/v2.ts) is one, so
 *  the host hands on the answer as it is. */
export type NodeFormCapabilities = {
  /** The model each tier of a model node runs on here. */
  models?: { fast?: string | null; default?: string | null; strong?: string | null };
  workflows?: {
    /** The providers a decision node's questions run on: whether each runs here, and why not. */
    decisions?: { providers?: readonly { id: string; available: boolean; reason?: string; note?: string }[] };
  };
};

/** One choice: the value it writes, its words, what it says under them, and whether it cannot be picked. */
export type Choice = { value: string; label: string; description?: string; disabled?: boolean };
/** A field's choices: its value is one of `options`. */
export type FieldChoices = { options: Choice[] };

const TIERS = ["fast", "default", "strong"] as const;
const isTier = (value: string): value is typeof TIERS[number] => (TIERS as readonly string[]).includes(value);

/** The choices of `field`, valued `value` on its node, or undefined for a field the form keeps plain. A value the
 *  document holds that the set lacks is kept among them, and so is one the server does not run: the form never drops
 *  or shuts what the document says. */
export function fieldChoices(field: NodeField, value: unknown, capabilities: NodeFormCapabilities | undefined): FieldChoices | undefined {
  const providers = capabilities?.workflows?.decisions?.providers;
  if (field.name === "provider" && providers) {
    return keep(value, providers.map((offer) => ({
      value: offer.id, label: offer.id,
      ...(offer.available ? (offer.note ? { description: offer.note } : {}) : { description: offer.reason ?? "Does not run on this server.", disabled: offer.id !== value }),
    })), "Not a provider this server lists.");
  }
  const models = capabilities?.models;
  if (field.name === "tier" && models && field.input.kind === "enum") {
    return keep(value, field.input.options.map((tier) => {
      const model = isTier(tier) ? models[tier] : undefined;
      return { value: tier, label: tier, ...(model ? { description: `Runs on ${model} here.` } : {}) };
    }), "Not a tier this server lists.");
  }
  return undefined;
}

/** `options`, with the document's value added when they lack it. */
function keep(value: unknown, options: Choice[], note: string): FieldChoices {
  return { options: typeof value === "string" && value !== "" && !options.some((option) => option.value === value) ? [...options, { value, label: value, description: note }] : options };
}
