// Result moderation runs on the text a tool would deliver, with the run identity supplied by its host.
import type { WebDecider } from "@parcha/agentrun-web";
import { guardParts, guardPolicy, guardWindows, withheldLine } from "@parcha/agentrun-web/server";

export const RESULT_CHECK_MS = 30_000;
export const RESULT_CHARS = 64_000;
export type ResultGuardMode = "off" | "shadow" | "gate";
export type ResultGuardAsk = {
  surface: "mcp" | "web"; tool: string; server?: string; arguments?: unknown; text: string;
  runId: string; agentId: string; labels?: Readonly<Record<string, string>>;
};
export type ConnectorResultQuestion = {
  kind: "connector_result"; agent_id: string; run_id: string; labels: Readonly<Record<string, string>>;
  tool: string; arguments: unknown; result_text: string; result_chars: number;
};
export type ConnectorResultAnswer = {
  verdict: "allow" | "refuse" | "unjudged"; reason_class?: string; text?: string; retryable?: boolean;
};
export type ResultGuardDeps = {
  mode: ResultGuardMode; check?: (question: ConnectorResultQuestion) => Promise<ConnectorResultAnswer>;
  decider?: WebDecider; log?: (line: string) => void; signal?: AbortSignal;
};
export type ResultGuardOutcome = {
  action: "deliver" | "withhold"; text: string; retryable?: boolean; sentChars: number;
  injection?: number | "unjudged"; harm?: Pick<ConnectorResultAnswer, "verdict" | "reason_class">;
};

function prefix(text: string, size: number): string {
  if (text.length <= size) return text;
  return text.slice(0, /[\uD800-\uDBFF]/.test(text[size - 1]!) ? size - 1 : size);
}

function questionOf(ask: ResultGuardAsk, text: string): ConnectorResultQuestion {
  const args = ask.arguments ?? {};
  const json = JSON.stringify(args);
  return {
    kind: "connector_result", agent_id: ask.agentId, run_id: ask.runId, labels: { ...ask.labels }, tool: ask.tool,
    arguments: json.length > 4_000 || typeof args !== "object" || Array.isArray(args) ? prefix(json, 4_000) : args,
    result_text: text, result_chars: ask.text.length,
  };
}

async function harmOf(ask: ResultGuardAsk, text: string, check: NonNullable<ResultGuardDeps["check"]>, signal: AbortSignal): Promise<ConnectorResultAnswer> {
  const missing = { verdict: "unjudged" } as const;
  if (signal.aborted) return missing;
  let stop!: () => void;
  const stopped = new Promise<typeof missing>(resolve => { stop = () => resolve(missing); });
  signal.addEventListener("abort", stop, { once: true });
  try {
    const answer = await Promise.race([check(questionOf(ask, text)), stopped]);
    return answer?.verdict === "allow" || answer?.verdict === "refuse" ? answer : missing;
  } catch {
    return missing;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

async function moderate(ask: ResultGuardAsk, deps: ResultGuardDeps, started: number): Promise<ResultGuardOutcome> {
  const text = prefix(ask.text, RESULT_CHARS);
  const deadline = AbortSignal.timeout(RESULT_CHECK_MS);
  const signal = deps.signal ? AbortSignal.any([deadline, deps.signal]) : deadline;
  const [answer, page] = await Promise.all([
    deps.check && harmOf(ask, text, deps.check, signal),
    deps.decider && guardParts(deps.decider, ask.tool, 200, guardWindows(text), { signal, ms: RESULT_CHECK_MS }, guardPolicy("gate")).catch(() => undefined),
  ]);
  const score = page?.injection && page.injection !== "unjudged" ? page.injection.score : undefined;
  const injection = !deps.decider ? undefined : score !== undefined && score >= 0 && score <= 1 ? score : "unjudged";
  const reason = answer?.reason_class;
  const harm = answer && { verdict: answer.verdict, ...(reason && /^[a-z0-9_]{1,64}$/.test(reason) ? { reason_class: reason } : {}) };
  const details = { sentChars: text.length, harm, injection } as const;
  let result: ResultGuardOutcome;
  if (answer?.verdict === "refuse" && answer.text) {
    result = { ...details, action: "withhold", text: answer.text, retryable: answer.retryable === true };
  } else if (page?.withheld) {
    result = { ...details, action: "withhold", text: withheldLine(ask.tool) };
  } else if ((answer && answer.verdict !== "allow") || injection === "unjudged") {
    result = { ...details, action: "withhold", retryable: true, text: withheldLine(ask.tool, true) };
  } else {
    const note = text.length < ask.text.length ? "\nThe rest of the connector result was not read." : "";
    result = { ...details, action: "deliver", text: text + note };
  }
  record(ask, deps, result, started);
  return result;
}

function record(ask: ResultGuardAsk, deps: ResultGuardDeps, result: ResultGuardOutcome, started: number) {
  try {
    deps.log?.(JSON.stringify({
      event: "result_guard", mode: deps.mode, surface: ask.surface, server: ask.server, tool: ask.tool,
      chars: ask.text.length, sent_chars: result.sentChars, injection: result.injection,
      harm: result.harm?.verdict, reason_class: result.harm?.reason_class,
      action: deps.mode === "shadow" && result.action === "withhold" ? "would_withhold" : result.action,
      latency_ms: Date.now() - started,
    }));
  } catch { /* A failed log cannot change delivery. */ }
}

/** Shadow returns the original text immediately. Gate delivers only the prefix that both checks saw. */
export async function guardResult(ask: ResultGuardAsk, deps: ResultGuardDeps): Promise<ResultGuardOutcome> {
  const started = Date.now();
  const pass = { action: "deliver", text: ask.text, sentChars: 0 } as const;
  if (deps.mode === "off" || (!deps.check && !deps.decider)) {
    record(ask, { ...deps, mode: "off" }, pass, started);
    return pass;
  }
  const checked = moderate(ask, deps, started);
  if (deps.mode === "gate") return checked;
  void checked.catch(() => {});
  return pass;
}
