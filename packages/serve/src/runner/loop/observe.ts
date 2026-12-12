// One trace belongs to a claim, even when a fault starts another pass.
// The request tickets that feed its chat spans still belong to each pass.
import type { AdapterEvent, AdapterFacts, AdapterSession, AgentAdapter, SessionSpec } from "@parcha/agentrun-kernel";
import { inputSaid } from "../../otel/content.js";
import { type SpecTrace, tracedEvent, tracedOwner } from "../../otel/genai.js";
import { genAiTracing, type GenAiTracing, type RunTrace } from "../../otel/tracer.js";
import type { Claim, LoopEnd } from "../loop-contract.js";

interface TraceSpec {
  readonly adapter: AgentAdapter;
  readonly facts: AdapterFacts | undefined;
  readonly session: SessionSpec;
  readonly trace?: SpecTrace;
}

export function observeTrace(tracing: Promise<GenAiTracing | undefined> | undefined, live: {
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

  // Unlike endingTrace, the adapter also catches a rejected trace end.
  // The promise attached to the stop handler includes the cleanup.
  async function traced(claim: Claim): Promise<LoopEnd> {
    try {
      const end = await live.run(claim);
      await trace?.end(end.state === "failed" ? end.error.code : undefined);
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
  };
}
