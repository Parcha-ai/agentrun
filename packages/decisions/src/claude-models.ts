// Which Claude models take a temperature and an effort. pi-ai's catalog says so for the models it lists (`compat`), and
// these families say so for every id, so a model the catalog does not know still gets an answer. Where the two differ, a
// refusal or an effort from either one stands: the catalog lacks Fable's temperature refusal and Opus 4.5's effort.
// Matched anywhere in the id, so a Bedrock, Vertex or OpenRouter name ("us.anthropic.claude-haiku-5-5-v1:0") reads as its model.
/** Opus 4.7 and later, the Claude 5 family, Fable and Mythos: a request with a (non-default) temperature is a 400. */
const REFUSES_TEMPERATURE = /claude-(?:fable|mythos|(?:opus|sonnet|haiku)-5|opus-4-[7-9])(?![0-9])/;
/** Opus 4.5 and later, Sonnet 4.6 and later, the Claude 5 family, Fable and Mythos. */
const TAKES_EFFORT = /claude-(?:fable|mythos|(?:opus|sonnet|haiku)-5|opus-4-[5-9]|sonnet-4-[6-9])(?![0-9])/;

/** What pi-ai's catalog says of a Claude model it lists. */
export type ClaudeFacts = { readonly refusesTemperature: boolean; readonly takesEffort: boolean };

type Listed = { readonly id: string; readonly compat?: { readonly supportsTemperature?: boolean; readonly forceAdaptiveThinking?: boolean } };
let listed: Promise<readonly Listed[]> | undefined;
/** pi-ai's Anthropic models, longest id first, so `claude-opus-5-5` is found before `claude-opus-5`. pi-ai is an optional
 *  peer: without it no model is listed, and the families alone answer. */
const catalog = (): Promise<readonly Listed[]> =>
  (listed ??= import("@earendil-works/pi-ai/providers/anthropic.models").then(
    (module) => (Object.values(module.ANTHROPIC_MODELS) as Listed[]).sort((a, b) => b.id.length - a.id.length),
    () => [],
  ));

/** Whether `model` names the catalog's `id`: the id whole, not the start of a later version (`claude-opus-5` is not named
 *  by `claude-opus-5-5`) nor the end of another name. */
const names = (model: string, id: string): boolean =>
  new RegExp(`(?:^|[^a-z0-9-])${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![0-9.]|-[0-9])`).test(model);

/** What pi-ai's catalog says of `model`, else undefined: a model it does not list, or no pi-ai installed. */
export async function claudeFacts(model: string): Promise<ClaudeFacts | undefined> {
  const entry = (await catalog()).find((each) => names(model, each.id));
  return entry && { refusesTemperature: entry.compat?.supportsTemperature === false, takesEffort: entry.compat?.forceAdaptiveThinking === true };
}

/** The temperature to send `model`: 0 where it takes one, none where it refuses one (by its `facts`, claudeFacts, or its family). */
export const temperatureFor = (model: string, facts?: ClaudeFacts): 0 | undefined => (facts?.refusesTemperature || REFUSES_TEMPERATURE.test(model) ? undefined : 0);
/** Whether `model` takes an effort (by its `facts`, claudeFacts, or its family). */
export const takesEffort = (model: string, facts?: ClaudeFacts): boolean => facts?.takesEffort === true || TAKES_EFFORT.test(model);

export type TemperatureRecord = { temperature_sent: number | null; temperature_applied: boolean | "unknown" };
/** `direct`: the request went to Anthropic itself. A proxy may drop the field silently, so through one it is unknown. */
export const temperatureRecord = (sent: number | undefined, direct: boolean): TemperatureRecord => ({
  temperature_sent: sent ?? null,
  temperature_applied: sent === undefined ? false : direct ? true : "unknown",
});
