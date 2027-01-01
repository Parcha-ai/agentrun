'use client';

import { useRef, useState } from 'react';
import type { RunMessage } from '../lib/run.ts';

type Step = Extract<RunMessage, { type: 'step' }>;
type Outcome = Exclude<RunMessage, Step> | null;
type Source = { id: string; text: string };

const DEFAULT_QUESTION = 'Can we require documentation approval without blocking emergency fixes?';

export default function Home() {
  const [question, setQuestion] = useState(DEFAULT_QUESTION);
  const [noEvidence, setNoEvidence] = useState(false);
  const [steps, setSteps] = useState<Step[]>([]);
  const [outcome, setOutcome] = useState<Outcome>(null);
  const [running, setRunning] = useState(false);
  const abort = useRef<AbortController | null>(null);

  async function run() {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    setSteps([]);
    setOutcome(null);
    setRunning(true);
    try {
      const response = await fetch('/api/run', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ question, noEvidence }),
        signal: controller.signal,
      });
      if (!response.ok || !response.body) {
        setOutcome({ type: 'error', message: (await response.json().catch(() => null))?.error ?? `HTTP ${response.status}` });
        return;
      }
      for await (const message of readLines(response.body)) {
        if (message.type === 'step') setSteps(current => upsert(current, message));
        else setOutcome(message);
      }
    } catch (error) {
      if (!controller.signal.aborted) setOutcome({ type: 'error', message: String(error) });
    } finally {
      if (abort.current === controller) setRunning(false);
    }
  }

  const searched = (steps.find(step => step.label === 'search')?.result as { sources?: Source[] } | undefined)?.sources ?? [];

  return (
    <main>
      <h1>AgentRun Next.js starter</h1>
      <p className="muted">
        A Next.js route runs an AgentRun workflow and streams each step to this page. The sources and Jev answers are
        scripted, so it needs no API key.
      </p>

      <form onSubmit={event => { event.preventDefault(); void run(); }}>
        <label htmlFor="question">Question</label>
        <textarea id="question" rows={2} value={question} onChange={event => setQuestion(event.target.value)} />
        <label className="check">
          <input type="checkbox" checked={noEvidence} onChange={event => setNoEvidence(event.target.checked)} />
          Simulate missing evidence (every passage scores 0.05)
        </label>
        <button type="submit" disabled={running || !question.trim()}>{running ? 'Running…' : 'Run workflow'}</button>
      </form>

      {steps.length > 0 && (
        <ol className="steps">
          {steps.map(step => (
            <li key={step.label} className={`step ${step.status}`}>
              <div className="step-head">
                <span className="badge">{step.status}</span>
                <strong>{step.label}</strong>
                <span className="muted">{step.kind}{step.durationMs !== undefined ? ` · ${step.durationMs} ms` : ''}</span>
              </div>
              <StepResult step={step} sources={searched} />
            </li>
          ))}
        </ol>
      )}

      {outcome?.type === 'complete' && (
        <section className="outcome complete">
          <h2>Evidence ({outcome.output.length} passages)</h2>
          {outcome.output.map(source => <p key={source.id}><code>{source.id}</code> {source.text}</p>)}
        </section>
      )}
      {outcome?.type === 'escalated' && (
        <section className="outcome escalated">
          <h2>Needs research</h2>
          <p>{outcome.summary}</p>
          <p className="muted">The workflow stopped instead of inventing an answer ({outcome.kind}).</p>
        </section>
      )}
      {outcome?.type === 'error' && (
        <section className="outcome failed">
          <h2>Run failed</h2>
          <p>{outcome.message}</p>
        </section>
      )}
    </main>
  );
}

function StepResult({ step, sources }: { step: Step; sources: Source[] }) {
  if (step.error) return <p className="error">{step.error}</p>;
  if (step.result === undefined) return null;
  if (step.kind === 'call') {
    const found = (step.result as { sources?: Source[] }).sources ?? [];
    return <ul>{found.map(source => <li key={source.id}><code>{source.id}</code> {source.text}</li>)}</ul>;
  }
  if (step.kind === 'sift') {
    const { kept, scores } = step.result as { kept: number[]; scores: (number | null)[] };
    return (
      <ul>
        {scores.map((score, index) => (
          <li key={index} className={kept.includes(index) ? 'kept' : 'dropped'}>
            {kept.includes(index) ? 'kept' : 'dropped'} <code>{sources[index]?.id ?? `#${index}`}</code> p = {score ?? '?'}
          </li>
        ))}
      </ul>
    );
  }
  if (step.kind === 'escalate') {
    return <p>{(step.result as { fired: boolean }).fired ? 'No evidence left: stop and ask for research.' : 'Evidence found: continue.'}</p>;
  }
  return <pre>{JSON.stringify(step.result, null, 2)}</pre>;
}

function upsert(steps: Step[], step: Step): Step[] {
  const index = steps.findIndex(existing => existing.label === step.label);
  if (index === -1) return [...steps, step];
  return steps.map((existing, i) => (i === index ? step : existing));
}

async function* readLines(body: ReadableStream<Uint8Array>): AsyncGenerator<RunMessage> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newline: number;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) yield JSON.parse(line) as RunMessage;
    }
  }
}
