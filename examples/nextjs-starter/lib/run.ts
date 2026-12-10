import { runTypedWorkflow, type WorkflowDeps, type WorkflowEvent } from '@parcha/agentrun-dsl';
import { evidenceWorkflow } from './workflow.ts';

/** One line of the NDJSON stream the page reads. */
export type RunMessage =
  | { type: 'step'; label: string; kind: string; status: 'running' | 'ok' | 'escalated' | 'failed'; durationMs?: number; result?: unknown; error?: string }
  | { type: 'complete'; output: { id: string; text: string }[] }
  | { type: 'escalated'; kind: string; summary: string }
  | { type: 'error'; message: string };

/**
 * Run the workflow and report each step as it starts and finishes.
 * `send` is called synchronously from the interpreter's events, so keep it cheap.
 */
export async function runWithSteps(input: { question: string }, deps: WorkflowDeps, send: (message: RunMessage) => void): Promise<void> {
  const effectOutputs = new Map<string, unknown>();
  const results = new Map<string, unknown>();
  const kinds = new Map<string, string>();

  const onEvent = (event: WorkflowEvent) => {
    const detail = (event.detail ?? {}) as Record<string, any>;
    switch (event.type) {
      case 'node.start':
        kinds.set(event.label, detail.kind);
        send({ type: 'step', label: event.label, kind: detail.kind, status: 'running' });
        break;
      case 'judge.answered':
        results.set(event.label, summarizeDecision(detail));
        break;
      case 'node.end':
        send({
          type: 'step', label: event.label, kind: detail.kind, status: detail.status,
          durationMs: detail.duration_ms,
          result: results.get(event.label) ?? effectOutputs.get(event.label),
          ...(detail.error ? { error: detail.error } : {}),
        });
        break;
      case 'escalate.evaluated':
        // An escalate check is not a timed step, so it reports once, when it has been evaluated.
        send({ type: 'step', label: event.label, kind: 'escalate', status: detail.fired ? 'escalated' : 'ok', result: { fired: detail.fired } });
        break;
    }
  };

  // Wrap the host's effect runner to show what each tool call returned.
  const runEffect: WorkflowDeps['runEffect'] = deps.runEffect && (async request => {
    const output = await deps.runEffect!(request);
    effectOutputs.set(request.node.label, output);
    return output;
  });

  try {
    const result = await runTypedWorkflow(evidenceWorkflow, input, { ...deps, runEffect, onEvent });
    if (result.status === 'complete') send({ type: 'complete', output: result.output });
    else send({ type: 'escalated', kind: result.escalation.kind, summary: result.escalation.summary });
  } catch (error) {
    send({ type: 'error', message: error instanceof Error ? error.message : String(error) });
  }
}

/** A sift's answer, reduced to what a person reads: each item's probability and which were kept. */
function summarizeDecision(detail: Record<string, any>) {
  if (detail.kind !== 'sift') return detail.value;
  const kept: number[] = detail.value?.kept ?? [];
  const scores = (detail.value?.answers ?? []).map((answer: any) => {
    const first = Object.values(answer?.answers ?? {})[0] as { noul?: number } | undefined;
    return first?.noul ?? null;
  });
  return { kept, scores };
}
