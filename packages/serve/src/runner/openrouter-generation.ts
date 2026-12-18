// What OpenRouter says a request cost, after the fact: its generation record (GET /api/v1/generation?id=<id>), read by
// the id OpenRouter gave the answer (the proxy's `stoppedGeneration`). A request a person stopped part way (an Esc) ends
// with no usage said, so the proxy can only bound what it cost; OpenRouter keeps its own record of it, which says what it
// charged. Measured 2026-12-10 against OpenRouter's own figures for the key: an agy request stopped 8 s into Gemini's
// thinking cost about $0.021, where the bound booked $0.081, and a Codex request stopped 9 s in cost nothing, where the
// bound booked $0.204. The record comes some seconds after the stop, so the read asks again until GENERATION_WAIT_MS has passed.
import { OPENROUTER_BASE } from "../provider.js";

/** How long a stopped request's booking waits for OpenRouter's record of it before it is booked at the stop's bound: three
 *  times the one wait measured (2026-12-10: a Gemini request aborted 8 s into its thinking had its record 15 s after the
 *  abort, none at 8.6 s). While it waits, the request holds its hold on the run's cap, so a cap with no room for another
 *  request's hold beside it keeps the next one waiting up to this long. */
export const GENERATION_WAIT_MS = 45_000;

/** The waits between asks: soon at first, then every 15 s, each cut to what is left of the wait. */
const ASK_AGAIN_MS = [1_000, 2_000, 4_000, 8_000, 15_000] as const;

export type GenerationAsk = {
  /** OpenRouter's id of the answer (`gen-...`). */
  readonly id: string;
  /** The key the request was sent on: the server's OpenRouter key. */
  readonly key: string;
  /** How long to keep asking (GENERATION_WAIT_MS). */
  readonly waitMs?: number;
  /** Ends the asking at once (the run's end): undefined is answered. */
  readonly signal?: AbortSignal;
  /** OpenRouter's API base (OPENROUTER_BASE); tests point it elsewhere. */
  readonly base?: string;
  readonly fetch?: typeof fetch;
};

/** A figure that is a cost: a finite number, never below 0. */
const costFigure = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined);

/** What a generation record says the request cost, in USD: its `total_cost`, and with the person's own provider key
 *  (`is_byok`) OpenRouter's fee there plus the provider's charge (`upstream_inference_cost`), else unknown. A record whose
 *  cost is missing or malformed says nothing. $0 is a figure: OpenRouter charged nothing for it. */
export function generationCostOf(answer: unknown): number | undefined {
  const data = typeof answer === "object" && answer !== null ? (answer as { data?: unknown }).data : undefined;
  if (typeof data !== "object" || data === null) return undefined;
  const record = data as { total_cost?: unknown; is_byok?: unknown; upstream_inference_cost?: unknown };
  const cost = costFigure(record.total_cost);
  if (cost === undefined || record.is_byok !== true) return cost;
  const upstream = costFigure(record.upstream_inference_cost);
  return upstream === undefined ? undefined : cost + upstream;
}

/** A wait of `ms`, ended early by `signal`. */
const pause = (ms: number, signal: AbortSignal | undefined) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => (clearTimeout(timer), signal?.removeEventListener("abort", done), resolve());
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });

/**
 * What OpenRouter's record of generation `id` says it cost, asked until it says (generationCostOf) or `waitMs` has
 * passed; undefined when it never says: a record not there yet (404), a refusal of the key (401, 403: asked no more), an
 * error or a malformed answer. Never throws. Nothing of the request's content is sent or said: the id alone, on the key.
 */
export async function openRouterGenerationCost(ask: GenerationAsk): Promise<number | undefined> {
  const send = ask.fetch ?? fetch;
  const end = Date.now() + (ask.waitMs ?? GENERATION_WAIT_MS);
  const url = `${ask.base ?? OPENROUTER_BASE}/v1/generation?id=${encodeURIComponent(ask.id)}`;
  for (let at = 0; !ask.signal?.aborted; at++) {
    try {
      const left = end - Date.now();
      const cut = ask.signal ? AbortSignal.any([ask.signal, AbortSignal.timeout(Math.max(1, left))]) : AbortSignal.timeout(Math.max(1, left));
      const answer = await send(url, { headers: { authorization: `Bearer ${ask.key}` }, signal: cut });
      if (answer.status === 401 || answer.status === 403) {
        await answer.body?.cancel().catch(() => undefined);
        return undefined;
      }
      if (answer.ok) {
        const cost = generationCostOf(await answer.json().catch(() => undefined));
        if (cost !== undefined) return cost;
      } else await answer.body?.cancel().catch(() => undefined);
    } catch {
      // Not answered (a timeout, the network): asked again while there is time.
    }
    const left = end - Date.now();
    if (left <= 0) return undefined;
    await pause(Math.min(ASK_AGAIN_MS[Math.min(at, ASK_AGAIN_MS.length - 1)], left), ask.signal);
  }
  return undefined;
}
