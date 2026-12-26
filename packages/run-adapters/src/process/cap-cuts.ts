// The cap's cut of a turn's answer (ModelTicket.capCut), for an agent that reads its cut answer only from its own stop:
// the Claude CLI from its result, an ACP agent (Goose, agy) from its prompt's stopReason max_tokens. Neither says that
// the run's cap limited that answer's output, so the adapter keeps what the runner's cap said of the last answer request
// it admitted, and a turn that ends cut says it on its turn_end (capCut).
import { raiseFigure } from "../kernel/cap/words.js";
import type { CapCut, CapCutAgain, ModelPort } from "../types.js";

/** A ticket's or a turn entry's `capCut` (ModelTicket.capCut) when it is one: two money figures of 0 or more. */
export function capCutOf(value: unknown): CapCut | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { capUsd, raiseToUsd } = value as { capUsd?: unknown; raiseToUsd?: unknown };
  const money = (usd: unknown): usd is number => typeof usd === "number" && Number.isFinite(usd) && usd >= 0;
  return money(capUsd) && money(raiseToUsd) ? { capUsd, raiseToUsd } : undefined;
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
  if (!again || !Number.isSafeInteger(tokens) || tokens <= 0) return { capUsd, raiseToUsd };
  let grown: number | undefined;
  try {
    grown = again(tokens);
  } catch {
    grown = undefined;
  }
  return typeof grown === "number" && Number.isFinite(grown) && grown >= 0 ? { capUsd, raiseToUsd: Math.max(raiseToUsd, raiseFigure(capUsd, grown)) } : { capUsd, raiseToUsd };
}

/** The runner's hooks, keeping the cap's cut (ModelTicket.capCut) of the last answer request they admitted: a request
 *  of the turn's own (never a side call, nor one that answers no turn). A turn whose final answer is cut asks these
 *  (`capCut`) at its end; `reset` at each turn's start. `asked`: every request asked for so far, side calls too. */
export function keptCapCuts(hooks: ModelPort): { hooks: ModelPort; capCut: () => CapCut | undefined; asked: () => number; reset: () => void } {
  let asked = 0;
  let last: CapCut | undefined;
  const beforeRequest: ModelPort["beforeRequest"] = async (request) => {
    asked += 1;
    const ticket = await hooks.beforeRequest(request);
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
  return { hooks: kept, capCut: () => last, asked: () => asked, reset: () => void (last = undefined) };
}
