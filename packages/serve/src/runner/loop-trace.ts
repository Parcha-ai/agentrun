// A run's GenAI trace on the loops beside the adapter loop: the workflow loop (workflow-loop.ts), the SDK loop
// (sdk-loop.ts) and the native loop (native-loop.ts). Each claim opens the run's trace and ends it with the claim, as the
// adapter loop does (adapter-loop.ts traced), through the one RunTrace API (otel/tracer.ts), whose mapping
// (otel/genai.ts) is the only one: a loop says what it saw (a model request admitted and how it ended, a call's start and
// end), never how a span reads it. Off (no OTLP endpoint), the tracing is none and nothing here makes a span or loads a
// module of OpenTelemetry.
import type { Ended, ModelPort, ModelRequest, ModelTicket, ModelUsage } from "@parcha/agentrun-kernel";
import { contentFiltered, MODERATED } from "../content-filter.js";
import { requestModel, type RequestNaming } from "../otel/genai.js";
import { genAiTracing, type GenAiTracing, type RunTrace } from "../otel/tracer.js";
import type { LoopEnd } from "./loop-contract.js";

/** A loop's tracing option: the runs' GenAI tracing. A run's own process is handed its posted tracing (run-child-deps.ts);
 *  absent, this process's (otel/tracer.ts genAiTracing: none unless its environment turns it on). */
export interface LoopTracing {
  readonly tracing?: Promise<GenAiTracing | undefined>;
}

/** A claim's trace of its run, opened at the claim's start (`startedAt`), or none when tracing is off. A tracing that
 *  failed to start is none: a trace never fails a claim. */
export async function claimTrace(options: LoopTracing, startedAt: number): Promise<RunTrace | undefined> {
  const tracing = await (options.tracing ?? genAiTracing()).catch(() => undefined);
  return tracing?.open({ startedAt });
}

/** The model error each failed end's run stopped on, where the end's own words don't say it (pi's turn fails with no
 *  words of its own: its model error is its journal's alone, which the run read finds there, store-view.ts endErrorOf).
 *  Held beside the end for its trace alone, never on it: an end is journaled and a run's process posts it to its runner,
 *  and neither carries this. Weak: it goes with the end. */
const modelErrors = new WeakMap<LoopEnd, string>();

/** `end` itself, its trace to read `words` as the model error its run stopped on (traceFailure); a failed end alone. */
export function withModelError<End extends LoopEnd>(end: End, words: string | undefined): End {
  if (end.state === "failed" && words !== undefined) modelErrors.set(end, words);
  return end;
}

/** The code a claim's trace ends with for its end: none unless it failed, `moderated` (the run's served error code,
 *  run-failure.ts) where the provider's content filter stopped its answer, by the end's words or the model error held
 *  for its trace (withModelError), which is the user's content and not a fault of the run, else the failure's own code.
 *  An alert on failing runs tells the two apart by the span's error.type. */
export function traceFailure(end: LoopEnd): string | undefined {
  if (end.state !== "failed") return undefined;
  const model = modelErrors.get(end);
  return contentFiltered(end.error.message) || (model !== undefined && contentFiltered(model)) ? MODERATED : end.error.code;
}

/** The claim's end (`ending`), its trace (`trace()`, read once the claim settles) ended with it as the adapter loop's
 *  is: a failed end with its code, a throw as `run-error`, any other end with no error. Every span still open ends there
 *  (an unfinished request or call, interrupted), and the trace's end never throws. */
export async function endingTrace(trace: () => RunTrace | undefined, ending: Promise<LoopEnd>): Promise<LoopEnd> {
  let end: LoopEnd;
  try {
    end = await ending;
  } catch (error) {
    await trace()?.end("run-error");
    throw error;
  }
  await trace()?.end(traceFailure(end));
  return end;
}

/** `port` with a chat span of the claim's trace for each model request it admits, as the adapter loop's port has
 *  (adapter-loop.ts counted): started once the request is admitted (a ticket), unless it is a paid tool's step, its model
 *  named by requestModel over `naming()`; ended by its afterRequest with its usage and how it ended. `trace()` is read at
 *  each request: none, no span. A request still open at the claim's end ends there, interrupted (tracer.ts). */
export function chatTraced(port: ModelPort, trace: () => RunTrace | undefined, naming: () => RequestNaming): ModelPort {
  // Each admitted request's span, by the turn it was admitted as, until its afterRequest ends it.
  const chats = new Map<number, ReturnType<RunTrace["request"]>>();
  return {
    beforeRequest: async (request: ModelRequest) => {
      const ticket = await port.beforeRequest(request);
      const on = trace();
      if (ticket && on && request.paid === undefined) chats.set(ticket.turn, on.request(requestModel(request.model, request.route, naming()), request.route));
      return ticket;
    },
    afterRequest: async (usage: ModelUsage, ticket?: ModelTicket, ended?: Ended) => {
      try {
        await port.afterRequest(usage, ticket, ended);
      } finally {
        const chat = ticket ? chats.get(ticket.turn) : undefined;
        if (chat) {
          chats.delete(ticket!.turn);
          chat(usage, ended);
        }
      }
    },
    ...(port.responded ? { responded: (ids: Record<string, string>, ticket?: ModelTicket) => port.responded!(ids, ticket) } : {}),
    ...(port.note ? { note: (model: string, request?: Parameters<NonNullable<ModelPort["note"]>>[1]) => port.note!(model, request) } : {}),
    ...(port.noteReturned ? { noteReturned: (note: string) => port.noteReturned!(note) } : {}),
    ...(port.outputMost ? { outputMost: (model: string, of: Parameters<NonNullable<ModelPort["outputMost"]>>[1]) => port.outputMost!(model, of) } : {}),
    ...(port.lastAnswered ? { lastAnswered: (model: string, of: Parameters<NonNullable<ModelPort["lastAnswered"]>>[1]) => port.lastAnswered!(model, of) } : {}),
    ...(port.sealedKept ? { sealedKept: () => port.sealedKept!() } : {}),
    ...(port.sealedMade ? { sealedMade: (hashes: readonly string[], ticket?: ModelTicket) => port.sealedMade!(hashes, ticket) } : {}),
    ...(port.cutRequest ? { cutRequest: (text: string) => port.cutRequest!(text) } : {}),
    ...(port.spentUsd ? { spentUsd: () => port.spentUsd!() } : {}),
  };
}

/** A call the loop runs itself (a workflow's call node, or a tool its model node calls), as an execute_tool span of the
 *  claim's trace from its start to its end: named `name`, its id `callId` (shown as `shownId`, where given). An error
 *  when `run` throws or `failed` reads its result as one (a call its own deadline cut too); one that throws once the
 *  claim's signal (`claim`) has aborted is left to the claim's end, which ends it interrupted. With no trace, `run`
 *  alone. */
export async function tracedCall<T>(trace: RunTrace | undefined, call: { readonly callId: string; readonly shownId?: string; readonly name: string }, run: () => Promise<T>, failed: (result: T) => boolean, claim?: AbortSignal): Promise<T> {
  if (!trace) return run();
  trace.event({ type: "tool_start", callId: call.callId, ...(call.shownId === undefined ? {} : { shownId: call.shownId }), name: call.name });
  let result: T;
  try {
    result = await run();
  } catch (error) {
    if (!claim?.aborted) trace.event({ type: "tool_end", callId: call.callId, isError: true });
    throw error;
  }
  trace.event({ type: "tool_end", callId: call.callId, isError: failed(result) });
  return result;
}
