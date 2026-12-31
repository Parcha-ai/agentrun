// The cap's cut of a turn's answer (ModelTicket.capCut), for an agent that reads its cut answer only from its own stop:
// the Claude CLI from its result, an ACP agent (Goose, agy) from its prompt's stopReason max_tokens. Neither says that
// the run's cap limited that answer's output, so the adapter keeps what the runner's cap said of the last answer request
// it admitted, and a turn that ends cut says it on its turn_end (capCut).
import { raiseFigure, SPEND_CAP_REACHED } from "../kernel/cap/words.js";
import type { CapCut, CapCutAgain, ModelPort, ModelRequest } from "../types.js";

/** A ticket's or a turn entry's `capCut` (ModelTicket.capCut) when it is one: two money figures of 0 or more. */
export function capCutOf(value: unknown): CapCut | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { capUsd, raiseToUsd, limit } = value as Partial<CapCut>;
  const money = (usd: unknown): usd is number => typeof usd === "number" && Number.isFinite(usd) && usd >= 0;
  return money(capUsd) && money(raiseToUsd) ? { capUsd, raiseToUsd, ...(limit === "turn" ? { limit } : {}) } : undefined;
}

/** A ticket's `capCut` (ModelTicket.capCut) when it is one, with its figure for the step asked again (CapCutAgain). */
export function capCutTicketOf(value: unknown): (CapCut & { again?: CapCutAgain }) | undefined {
  const cut = capCutOf(value);
  if (!cut) return undefined;
  const again = (value as { again?: unknown }).again;
  return typeof again === "function" ? { ...cut, again: again as CapCutAgain } : cut;
}

/** The cap's cut `cut` of a step its client asks again with `tokens` more input than it had (an answer kept whole in its
 *  history, the prompt sent again): the cap that sends that (CapCutAgain), rounded up to the cent as ever, never below the
 *  figure it had. A cut with no `again`, no tokens, or a figure that is none: as it was. */
export function capCutAgain(cut: CapCut & { again?: CapCutAgain }, tokens: number): CapCut {
  const { capUsd, raiseToUsd, again } = cut;
  const figures: CapCut = { capUsd, raiseToUsd, ...(cut.limit === "turn" ? { limit: cut.limit } : {}) };
  if (!again || !Number.isSafeInteger(tokens) || tokens <= 0) return figures;
  let grown: number | undefined;
  try {
    grown = again(tokens);
  } catch {
    grown = undefined;
  }
  return typeof grown === "number" && Number.isFinite(grown) && grown >= 0 ? { ...figures, raiseToUsd: Math.max(raiseToUsd, raiseFigure(capUsd, grown)) } : figures;
}

/** Whether a request's admission refused it for the run's spend cap, read from the error's fields alone: the cap's own
 *  error (CapRefused, its `code`), or the runner's stop for the cap's verdict (HarnessRunError, its `refusal`: the
 *  verdict's Refusal.code). Never from its words. */
export const capRefusal = (error: unknown): boolean => {
  const fields = error as { code?: unknown; refusal?: unknown } | undefined;
  return fields?.code === SPEND_CAP_REACHED || fields?.refusal === SPEND_CAP_REACHED;
};

/** Whether a request's admission refused it because the run rests, ended or was stopped (its cap, a park, a stop), by the
 *  error's fields alone. Any other refusal is the request's own. */
const restRefusal = (error: unknown): boolean => {
  const fields = error as { code?: unknown; reason?: unknown } | undefined;
  return capRefusal(error) || fields?.code === "ADMISSION_CLOSED" || fields?.code === "TURN_PARKED" || fields?.reason === "aborted";
};

/** The runner's hooks, keeping the cap's cut (ModelTicket.capCut) of the last answer request they admitted: a request
 *  of the turn's own (never a side call, nor one that answers no turn). A turn whose final answer is cut asks these
 *  (`capCut`) at its end; `reset` at each turn's start. `asked`: every request asked for so far, side calls too.
 *  `rests`: whether the main conversation's last request, a summary of it too, was refused because the run rests: what
 *  its client then says failed is no failure of the provider's. The next one admitted ends that. */
export function keptCapCuts(hooks: ModelPort, first?: (request: ModelRequest) => Promise<unknown>): { hooks: ModelPort; capCut: () => CapCut | undefined; asked: () => number; rests: () => boolean; reset: () => void } {
  let asked = 0;
  let last: CapCut | undefined;
  let rests = false;
  const beforeRequest: ModelPort["beforeRequest"] = async (whole) => {
    asked += 1;
    // The messages' words are for `first` alone.
    const { sentInto: _words, ...request } = whole;
    // A client that goes while its request waits here takes it back.
    if (first) await new Promise<void>((resolve, reject) => {
      const gone = () => reject(request.signal!.reason);
      if (request.signal?.aborted) return gone();
      request.signal?.addEventListener("abort", gone, { once: true });
      first(whole).then(() => resolve(), reject).finally(() => request.signal?.removeEventListener("abort", gone));
    });
    const main = !request.side && request.host === undefined && request.conversation === undefined;
    let ticket: Awaited<ReturnType<ModelPort["beforeRequest"]>>;
    try {
      ticket = await hooks.beforeRequest(request);
    } catch (error) {
      if (main) rests = restRefusal(error);
      throw error;
    }
    if (main) rests = false;
    if (!request.side && !request.unanswered) last = capCutOf((ticket as { capCut?: unknown } | undefined)?.capCut);
    return ticket;
  };
  const kept = new Proxy(hooks, {
    get(target, prop) {
      if (prop === "beforeRequest") return beforeRequest;
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
  return { hooks: kept, capCut: () => last, asked: () => asked, rests: () => rests, reset: () => void (last = undefined) };
}
