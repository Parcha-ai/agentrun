// One trace belongs to a claim, even when a fault starts another pass.
// The request tickets that feed its chat spans still belong to each pass.
import type { AdapterEvent, AdapterFacts, AdapterSession, AgentAdapter, ModelPortEvent, ModelTicket, SessionSpec } from "@parcha/agentrun-kernel";
import { inputSaid } from "../../otel/content.js";
import { type SpecTrace, tracedEvent, tracedOwner } from "../../otel/genai.js";
import { genAiTracing, type GenAiTracing, type RunTrace } from "../../otel/tracer.js";
import { type StepMarks, stepMarks, stepNow } from "../../step-marks.js";
import type { PreIntentCall } from "../adapters/pi.js";
import type { Claim, LoopEnd } from "../loop-contract.js";
import { traceFailure } from "../loop-trace.js";

interface TraceSpec {
  readonly adapter: AgentAdapter;
  readonly facts: AdapterFacts | undefined;
  readonly session: SessionSpec;
  readonly trace?: SpecTrace;
}

export function observeTrace(tracing: Promise<GenAiTracing | undefined> | undefined, live: {
  readonly log: ((line: string) => void) | undefined;
  readonly redact: (text: string) => string;
  mcp(name: string): boolean;
  run(claim: Claim): Promise<LoopEnd>;
}) {
  // A disabled or rejected tracer is ready too. Only an unresolved
  // initializer makes the caller await before opening the trace.
  let ready: { readonly now: GenAiTracing | undefined } | undefined;
  const made = (now: GenAiTracing | undefined) => (ready = { now });
  const pending = (tracing ?? genAiTracing()).then(made, () => made(undefined));
  let trace: RunTrace | undefined;

  function open(traceOn: GenAiTracing | undefined, runId: string, claimedAt: number, spec: TraceSpec) {
    trace ??= traceOn?.open({ startedAt: claimedAt, redact: live.redact });
    const { agent, caller, ...route } = spec.trace ?? {};
    trace?.known({
      runId, ...tracedOwner({ agent, caller }, live.redact), harness: spec.adapter.id,
      ...(spec.facts?.wire === "plan" ? { plan: true } : {}), ...route,
    });
    if (traceOn?.content && spec.session.system.length) trace?.event({ type: "instructions", parts: spec.session.system });
  }

  function event(value: AdapterEvent) {
    trace?.event(tracedEvent(value, {
      mcp: live.mcp, redact: live.redact, ...(ready?.now?.content ? { content: true } : {}),
    }));
  }

  function inputs(session: AdapterSession): AdapterSession {
    return ready?.now?.content ? inputSaid(session, (text) => trace?.event({ type: "input", text })) : session;
  }

  // Each pass binds its own log. The steps already said, the first request
  // time and the first gated call belong to the whole claim.
  let write: StepMarks = () => {};
  const marked = new Set<string>();
  function bindSteps(runId: string) {
    write = stepMarks(runId, live.log);
  }
  function markOnce(step: string, startedAt: number, endedAt?: number) {
    if (marked.has(step)) return;
    marked.add(step);
    write(step, startedAt, undefined, endedAt);
  }

  // Only the caller knows which tickets are the session's own. Its first
  // request starts both clocks, even if the provider answers with an error.
  const ownTurns = new Set<number>();
  let firstRequestAt: number | undefined;
  function ownRequest(turn: number): boolean {
    ownTurns.add(turn);
    if (firstRequestAt !== undefined) return false;
    firstRequestAt = stepNow();
    // A point: it ends where it began, on this one reading of the clock.
    markOnce("loop.model.request", firstRequestAt, firstRequestAt);
    return true;
  }
  function began(ticket?: ModelTicket) {
    if (firstRequestAt === undefined || !ticket || !ownTurns.has(ticket.turn)) return;
    markOnce("loop.model.first_token", firstRequestAt);
  }
  function modelEvent(event: ModelPortEvent) {
    if (event.type !== "request_end" || !ownTurns.delete(event.turn) || firstRequestAt === undefined) return;
    if (event.ended?.end === "answered" && event.ended.label !== "error") markOnce("loop.model.response", firstRequestAt);
  }

  // Measure the first non-nested call from its gate through the next
  // request of the session's own. Side requests leave its result pending.
  let gateCall: string | undefined;
  let gateAllowedAt: number | undefined;
  let resultAt: number | undefined;
  const isGateCall = (id: string) => id === gateCall;

  function beginGate(call: PreIntentCall) {
    if (call.nested !== true) gateCall ??= call.callId;
    return isGateCall(call.callId) && !marked.has("loop.gate");
  }
  function gateAllowed() {
    gateAllowedAt = stepNow();
  }
  function beginTool(id: string) {
    const marking = isGateCall(id);
    if (marking && gateAllowedAt !== undefined) markOnce("loop.tool.checkpoint", gateAllowedAt);
    return marking;
  }
  function toolReturned() {
    if (!marked.has("loop.tool.result")) resultAt = stepNow();
  }
  function markResult() {
    if (resultAt === undefined) return;
    markOnce("loop.tool.result", resultAt);
    resultAt = undefined;
  }

  // Unlike endingTrace, the adapter also catches a rejected trace end.
  // The promise attached to the stop handler includes the cleanup.
  async function traced(claim: Claim): Promise<LoopEnd> {
    try {
      const end = await live.run(claim);
      await trace?.end(traceFailure(end));
      return end;
    } catch (error) {
      await trace?.end("run-error");
      throw error;
    } finally {
      trace = undefined;
    }
  }

  return {
    get ready() { return ready; },
    get trace() { return trace; },
    get content() { return ready?.now?.content; },
    pending, open, event, inputs, traced,
    bindSteps, markOnce, ownRequest, began, modelEvent,
    isGateCall, beginGate, gateAllowed, beginTool, toolReturned, markResult,
  };
}
