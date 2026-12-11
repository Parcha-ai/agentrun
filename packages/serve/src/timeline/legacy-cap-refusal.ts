/** Every cap-shaped error prefix, for presenting the words on an already classified refusal. */
export const LEGACY_CAP_REFUSAL_PREFIX = /^spend_cap_reached(?: \([^)]*\))?: /;

/** Distinct archived forms. Timeline read the proxy envelope, while the old spend reader filtered the exact opening. */
export function legacyCapRefusal(errorMessage: unknown): "spend_opening" | "proxy_cap" | undefined {
  if (typeof errorMessage !== "string") return undefined;
  if (errorMessage.startsWith("spend_cap_reached: the next model request was not sent.")) return "spend_opening";
  if (proxyAnswerOf(errorMessage)?.code === "spend_cap_reached") return "proxy_cap";
}

/** Presence of the envelope makes this a current row, including a malformed or uncategorized answer. */
export function requestOutcomeOf(message: { agentrunRequestOutcome?: unknown }): "legacy" | "answer" | "cap" {
  if (!Object.hasOwn(message, "agentrunRequestOutcome")) return "legacy";
  const outcome = message.agentrunRequestOutcome as { kind?: unknown; category?: unknown } | null | undefined;
  return outcome?.kind === "refused" && outcome.category === "cap" ? "cap" : "answer";
}

/** The model proxy's own answer in pi's error for a request (`type` "agentrun_proxy"), its code and words, read by its
 *  fields after the HTTP status pi-ai puts first (a bare status or the Messages API error), or as the whole error when it came
 *  as a stream's error event (pi-ai's error is then the event's data, as the stall's is); undefined for any other error. */
export function proxyAnswerOf(errorMessage: unknown): { code?: string; message?: string } | undefined {
  if (typeof errorMessage !== "string") return undefined;
  const at = errorMessage.indexOf("{");
  if (at < 0) return undefined;
  const head = errorMessage.slice(0, at);
  // The provider's name is any word with no space (agentrun-session today; a route's own, such as openrouter/anthropic):
  // the body's fields, never the name, say whose refusal it is.
  if (head !== "" && !/^\d{3}\s*$/.test(head) && !/^\S+ API error \(\d{3}\):\s*$/.test(head)) return undefined;
  try {
    const body = JSON.parse(errorMessage.slice(at)) as { type?: unknown; code?: unknown; message?: unknown; error?: { type?: unknown; code?: unknown; message?: unknown } } | null;
    const error = body?.error ?? body;
    if (error?.type !== "agentrun_proxy") return undefined;
    return { ...(typeof error.code === "string" ? { code: error.code } : {}), ...(typeof error.message === "string" ? { message: error.message } : {}) };
  } catch {
    return undefined;
  }
}
