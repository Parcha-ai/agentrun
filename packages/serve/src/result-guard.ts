// Result moderation runs on the text a tool would deliver, with the run identity supplied by its host.
import { RESULT_CHECK_MS } from "./learning-judge.js";
import { logLine } from "./print.js";
import { until } from "./until.js";
import type { WebDecider } from "@parcha/agentrun-web";
import { guardParts, guardPolicy, guardWindows, withheldLine } from "@parcha/agentrun-web/server";

export { RESULT_CHECK_MS };
export const RESULT_CHARS = 64_000;
export type ResultGuardMode = "off" | "shadow" | "gate";
export type ResultGuardAsk = {
  surface: "mcp" | "web"; tool: string; server?: string; arguments?: unknown; text: string;
  runId: string; agentId: string; labels?: Readonly<Record<string, string>>;
  /** The call the text answers, for the log line. */
  callId?: string;
};
export type ConnectorResultQuestion = {
  kind: "connector_result"; agent_id: string; run_id: string; labels: Readonly<Record<string, string>>;
  tool: string; arguments: unknown; result_text: string; result_chars: number;
};
export type ConnectorResultAnswer = {
  skipped?: "busy"; status?: number;
  verdict: "allow" | "refuse" | "unjudged"; reason_class?: string; text?: string; retryable?: boolean;
};
export type ResultGuardDeps = {
  mode: ResultGuardMode;
  /** `until` is when the delivery's own check ends (ms since the epoch): a check waiting its turn gives up before it. */
  check?: (question: ConnectorResultQuestion, signal?: AbortSignal, until?: number) => Promise<ConnectorResultAnswer>;
  decider?: Pick<WebDecider, "guard">; log?: (line: string) => void; signal?: AbortSignal;
  /** The claim's saved judge key did not open or could not be read: its record says the injection check did not run. */
  noInjection?: true;
};
export type ResultGuardOutcome = {
  action: "deliver" | "withhold"; text: string; retryable?: boolean; sentChars: number;
  injection?: number | "unjudged"; disclosure?: number | "unjudged"; markedBy?: "injection" | "both"; pieces?: number; near?: { score: number; disclosure: number }; harm?: Pick<ConnectorResultAnswer, "verdict" | "reason_class">;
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

// Why a check has no answer, as its log line says it. Fixed words, never an error's own text.
type NoAnswer = "stopped" | "cut" | "timeout" | "busy" | "ceiling" | "error";

/** Read as the check settles, so a failure before a stop stays an error. A web read's signal ends at its deadline or at
 *  a stop and does not say which, so it is only "cut". */
function noAnswerOf(ask: ResultGuardAsk, caller: AbortSignal | undefined, deadline: AbortSignal): NoAnswer {
  if (deadline.aborted) return "timeout";
  if (!caller?.aborted) return "error";
  if ((caller.reason as { name?: unknown } | undefined)?.name === "TimeoutError") return "timeout";
  return ask.surface === "web" ? "cut" : "stopped";
}

// The host's refusal for a check it could not make, not for what it read.
const unmade = (answer: ConnectorResultAnswer) => answer.verdict === "refuse" && answer.retryable === true && answer.reason_class === "check_unavailable";

type HostAnswer = ConnectorResultAnswer & { tries?: number };

async function harmOf(ask: ResultGuardAsk, text: string, check: NonNullable<ResultGuardDeps["check"]>, signal: AbortSignal, deadline: number, unanswered: () => void): Promise<HostAnswer> {
  const missing: HostAnswer & { tries: number } = { verdict: "unjudged", tries: 0 };
  const once = async (): Promise<HostAnswer> => {
    if (signal.aborted) return missing;
    try {
      const question = questionOf(ask, text);
      missing.tries++;
      const answer = await until(check(question, signal, deadline), signal);
      if (answer?.verdict === "allow" || answer?.verdict === "refuse") return answer;
      if (answer?.skipped === "busy") return { ...answer, tries: missing.tries };
      if (answer?.verdict === "unjudged" && answer.status !== undefined) missing.status = answer.status;
      return missing;
    } catch {
      return missing;
    }
  };
  const first = await once();
  if (first === missing) unanswered();
  if (!unmade(first)) return first;
  // Asked once more in what is left of the bound. Only a verdict replaces the first answer.
  const second = await once();
  return second.verdict === "unjudged" ? first : second;
}

const oneLine = (tool: string) => tool.replace(/[\r\n\u2028\u2029]/g, "");

function notice(ask: ResultGuardAsk, retryable = false): string {
  if (ask.surface === "web") return withheldLine(ask.tool, retryable);
  const tool = oneLine(ask.tool);
  return retryable
    ? `this tool result was withheld: result moderation is unavailable right now. The call itself already ran; run it again only if it only reads data ${tool}`
    : `this tool result was withheld by result moderation ${tool}`;
}

// A web read has one outcome and deadline. Each host question carries just its own page window.
async function webHarmOf(ask: ResultGuardAsk, check: NonNullable<ResultGuardDeps["check"]>, signal: AbortSignal, stop: AbortController, deadline: number, unanswered: () => void): Promise<HostAnswer> {
  const answers = await Promise.all(guardWindows(ask.text).map(async text => {
    const answer = await harmOf({ ...ask, text }, text, check, signal, deadline, unanswered);
    if (answer.verdict === "refuse") stop.abort();
    return answer;
  }));
  return answers.find(a => a.verdict === "refuse") ?? answers.find(a => a.verdict !== "allow") ?? answers[0]!;
}

async function moderate(ask: ResultGuardAsk, deps: ResultGuardDeps, started: number): Promise<ResultGuardOutcome> {
  const text = prefix(ask.text, RESULT_CHARS);
  const deadline = AbortSignal.timeout(RESULT_CHECK_MS);
  const ends = Date.now() + RESULT_CHECK_MS;
  const stop = new AbortController();
  const signal = AbortSignal.any([deadline, stop.signal, ...(deps.signal ? [deps.signal] : [])]);
  const missed = new Set<NoAnswer>();
  const unanswered = () => void missed.add(noAnswerOf(ask, deps.signal, deadline));
  const harmCheck = deps.check && (ask.surface === "web"
    ? webHarmOf(ask, deps.check, signal, stop, ends, unanswered)
    : harmOf(ask, text, deps.check, signal, ends, unanswered));
  const pageCheck = deps.decider && guardParts(deps.decider, ask.tool, 200, guardWindows(text), { signal, ms: RESULT_CHECK_MS }, guardPolicy("gate")).catch(() => undefined)
    .then(page => {
      if (page?.wall.error?.code === "operator_jev_ceiling") missed.add("ceiling");
      else if (!page || page.injection === "unjudged") unanswered();
      return page;
    });
  const answer = await harmCheck;
  if (answer?.skipped && deps.mode !== "gate") {
    stop.abort();
    return skipped(ask, deps, started);
  }
  const page = await pageCheck;
  const judged = page && page.injection !== "unjudged" ? page.injection : undefined;
  const unjudged = Boolean(deps.decider) && !judged;
  const injection = deps.decider ? judged?.score ?? "unjudged" : undefined;
  const reason = answer?.reason_class;
  const harm = answer && { verdict: answer.verdict, ...(reason && /^[a-z0-9_]{1,64}$/.test(reason) ? { reason_class: reason } : {}) };
  const details = {
    sentChars: ask.surface === "web" ? ask.text.length : text.length, harm, injection,
    ...(judged && { disclosure: judged.disclosure ?? "unjudged" as const }), ...(judged?.by && { markedBy: judged.by }), ...(page?.pieces && { pieces: page.pieces }), ...(page?.near && { near: page.near }),
  } as const;
  let result: ResultGuardOutcome;
  if (answer?.verdict === "refuse") {
    result = { ...details, action: "withhold", text: answer.text || notice(ask, answer.retryable === true), retryable: answer.retryable === true };
  } else if (page?.wall.error?.code === "operator_jev_ceiling") {
    // The tool already ran. Only a fresh read can safely retry this check.
    result = page.refusal?.retryable
      ? { ...details, action: "withhold", retryable: true, text: notice(ask, true) }
      : { ...details, action: "withhold", text: "Result withheld because the operator Jev ceiling was reached for this run." };
  } else if (page?.withheld && !unjudged) {
    result = { ...details, action: "withhold", text: notice(ask) };
  } else if ((answer && answer.verdict !== "allow") || unjudged) {
    result = { ...details, action: "withhold", retryable: true, text: notice(ask, true) };
  } else {
    const note = text.length < ask.text.length ? "\nThe rest of this result was not read." : "";
    result = { ...details, action: "deliver", text: text + note };
  }
  if (answer?.skipped) missed.add("busy");
  // A stop is named only where nothing else kept a check from its answer.
  const why = answer?.verdict === "refuse" ? undefined : [...missed].find(word => word !== "stopped") ?? [...missed][0];
  const host = answer?.verdict === "unjudged" ? answer : undefined;
  const failure = why && {
    no_answer: why,
    no_answer_from: host ? (unjudged ? "both" : "host") : "page",
    ...numbers("host", host?.status, host?.tries),
    ...(unjudged && numbers("page", page?.wall.error?.status, page?.wall.error?.attempts)),
  } as const;
  record(ask, deps, result, started, answer?.skipped, page?.wall.error?.code === "operator_jev_ceiling", failure);
  return result;
}

function numbers(side: "host" | "page", status: unknown, tries: unknown) {
  return {
    ...(typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 && { [side + "_status"]: status }),
    ...(typeof tries === "number" && Number.isInteger(tries) && tries >= 0 && tries <= 99 && { [side + "_tries"]: tries }),
  };
}

function record(ask: ResultGuardAsk, deps: ResultGuardDeps, result: ResultGuardOutcome, started: number, skipped?: "busy", ceiling = false, failure?: { no_answer: NoAnswer; no_answer_from: "host" | "page" | "both" }) {
  try {
    const route = deps.check ? (deps.decider ? "host+direct" : "host") : deps.decider ? "direct" : "none";
    const reason = ceiling ? "operator_jev_ceiling" : skipped ?? result.harm?.reason_class ?? (route === "none" ? "none"
      : result.retryable ? "unjudged" : result.action === "withhold" ? "refuse" : deps.noInjection ? "injection_not_run" : "allow");
    deps.log?.(logLine("result_guard", {
      mode: deps.mode, surface: `agentrun_${ask.surface}`, run_id: ask.runId, ...(ask.server && { server: ask.server }), tool: ask.tool,
      chars: ask.text.length, sent_chars: result.sentChars,
      ...(result.injection !== undefined && { injection: result.injection }),
      ...(result.disclosure !== undefined && { disclosure: result.disclosure }),
      ...(result.markedBy && { marked_by: result.markedBy }),
      ...(result.pieces && { pieces: result.pieces }),
      ...(result.near && { near_injection: result.near.score, near_disclosure: result.near.disclosure }),
      ...(deps.noInjection && { injection: "not_run" }),
      ...(result.harm && { harm: result.harm.verdict }),
      reason_class: reason, route, judged_chars: result.sentChars,
      ...(route === "none" && { judge: "none" }),
      ...(skipped && { skipped }),
      action: deps.mode !== "gate" && result.action === "withhold" ? "would_withhold" : result.action,
      latency_ms: Date.now() - started,
      ...failure,
      ...(ask.callId && /^[\w.:|/-]{1,200}$/.test(ask.callId) && { call: ask.callId }),
    }));
  } catch { /* A failed log cannot change delivery. */ }
}

function skipped(ask: ResultGuardAsk, deps: ResultGuardDeps, started: number): ResultGuardOutcome {
  const pass = { action: "deliver", text: ask.text, sentChars: 0 } as const;
  record(ask, deps, pass, started, "busy");
  return pass;
}

// Shadow checks run behind their deliveries, waiting for slots when the pool is full. Each holds its whole text, so
// both their number and their text are bounded; one past either is skipped as busy.
export const SHADOW_CHECKS = 32;
const SHADOW_CHARS = SHADOW_CHECKS * RESULT_CHARS;
let shadowChecks = 0;
let shadowChars = 0;

/** Shadow returns the original text immediately. Gate delivers only the prefix that the configured checks saw. */
export async function guardResult(ask: ResultGuardAsk, deps: ResultGuardDeps): Promise<ResultGuardOutcome> {
  const started = Date.now();
  const pass = { action: "deliver", text: ask.text, sentChars: 0 } as const;
  if (deps.mode === "off") return pass;
  if (!deps.check && !deps.decider) {
    record(ask, deps, pass, started);
    return pass;
  }
  if (deps.mode === "gate") return moderate(ask, deps, started);
  const chars = ask.text.length;
  if (shadowChecks >= SHADOW_CHECKS || (shadowChecks > 0 && shadowChars + chars > SHADOW_CHARS)) return skipped(ask, deps, started);
  shadowChecks++;
  shadowChars += chars;
  void moderate(ask, deps, started).catch(() => {}).finally(() => { shadowChecks--; shadowChars -= chars; });
  return pass;
}
