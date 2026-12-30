// A CLI's resume, for a call its transcript left dangling (a tool use with no result): the one decision every CLI harness
// shares. A call that never reached its intent (no effect for tool:<callId> among the drive's records: the session's own,
// on the run's journal, never read from the CLI's transcript) goes through the tool bridge, the host's gate first, then
// its intent, the call and its result, all journaled, and only then is it settled into the CLI's transcript, before the
// CLI starts again. So a call a park held (it never started) runs once its approval is in, under the id the model gave
// it. A call that ran to its end before the CLI recorded its result (a read beside a call the gate parked: the park let
// the session go before the CLI wrote the read's result) is settled with the outcome the records hold, read back through
// the bridge's memo: never run again, never asked again. A replay-safe call cut off before its end in the turn a crash or
// a lapse left open (the process died, or its lease lapsed while the result was on its way to the store) was released by
// the drive's open (`kernel.retry`): it runs again through the bridge, as pi's does, and its result is settled, so the
// model reads the call's result and never an "interrupted" in its place. It runs again only as its intent recorded it:
// the transcript is a file the run's own processes can write, so one whose tool or input differs from the record is
// left to the CLI, answered interrupted, never run with what the file says; so is one the bridge has no tool for (a
// harness's own built-in), never answered "unknown tool". A call that is never replayed and was cut off
// (an end the records mark interrupted), and one a stop cut (its turn ended interrupted), are the CLI's own recovery as
// before: never run again here. A gate that parks again rejects out of here with nothing written and nothing settled.
import type { DriveContext, SessionState } from '../kernel/index.js';
import { openTurn } from './records.js';
import { type ToolBridge, toolKey } from './tools.js';
import type { EditHunk } from '../types.js';

/** A tool use the CLI's transcript left with no result: its id, the host tool it calls and its input. */
export interface DanglingCall {
  callId: string;
  tool: string;
  args: unknown;
}

/** A call's result, as it is settled into the CLI's transcript: its text, and whether it is an error. */
export interface CallOutcome {
  text: string;
  isError: boolean;
  /** An edit's hunks, for the transcript's display field, never its content. */
  hunks?: EditHunk[];
}

/** The dangling calls that never reached their intent: no effect of theirs in the drive's records. */
export function unstartedCalls(ctx: Pick<DriveContext, 'state'>, dangling: readonly DanglingCall[]): DanglingCall[] {
  const effects = ctx.state().effects;
  return dangling.filter((call) => !effects.has(toolKey(call.callId)));
}

/** `value` as JSON with each object's keys in order, so two inputs that differ only in key order read the same. A
 *  missing input reads as `{}`, as the bridge and the transcripts give a call with none. */
function canonical(value: unknown): string {
  const sorted = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(sorted) : v !== null && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted((v as Record<string, unknown>)[k])])) : v;
  return JSON.stringify(sorted(value ?? {})) ?? 'null';
}

/** The dangling calls the drive released to run again (replay-safe, cut off before their end: `kernel.retry`) in the turn
 *  a crash or a lapse left open, each as its intent recorded it: the transcript's tool and input must be the recorded
 *  ones (its step `tool.<name>` and its input), else it is not run again. The transcript is a file the run's processes
 *  can write; the intent is the drive's own record, of the call the gate let through. And `bridge` must have the tool:
 *  a call it cannot run (a harness's own built-in, recorded under the same `tool.<name>` steps, or a tool gone since) is
 *  the CLI's to answer interrupted, never "unknown tool". A call a stop cut ended its turn (interrupted) with it: never
 *  run again, it is the CLI's to answer interrupted. */
export function releasedCalls(ctx: DriveContext, dangling: readonly DanglingCall[], bridge: Pick<ToolBridge, 'get'>): DanglingCall[] {
  const state = ctx.state();
  const open = new Set(openTurn(state)?.calls.map((effect) => effect.key) ?? []);
  return dangling.filter((call) => {
    const key = toolKey(call.callId);
    const recorded = state.effects.get(key);
    return (
      recorded?.status === 'pending' &&
      open.has(key) &&
      recorded.name === `tool.${call.tool}` &&
      canonical(recorded.input) === canonical(call.args) &&
      bridge.get(call.tool) !== undefined
    );
  });
}

/** The dangling calls whose end the drive's records hold: completed, failed of their own accord (not cut off), or cut off
 *  with an end the host knows (EffectError.known). */
export function endedCalls(ctx: Pick<DriveContext, 'state'>, dangling: readonly DanglingCall[]): DanglingCall[] {
  const effects = ctx.state().effects;
  return dangling.filter((call) => {
    const effect = effects.get(toolKey(call.callId));
    return effect?.status === 'completed' || (effect?.status === 'failed' && (effect.error?.interrupted !== true || effect.error.known === true));
  });
}

/**
 * Each dangling call that never reached its intent, and each replay-safe one the drive released, through `bridge` (gate,
 * intent, call, result), and each one whose end the records hold read back through it (its memo: nothing runs, nothing
 * is asked), then `settle`d into the CLI's transcript, one call after another in the transcript's order. A call that is
 * never replayed and was cut off, nothing known of its end, is left as it is.
 */
export async function resumeUnstartedCalls(
  ctx: DriveContext,
  bridge: ToolBridge,
  dangling: readonly DanglingCall[],
  settle: (call: DanglingCall, outcome: CallOutcome) => Promise<void>,
): Promise<void> {
  const taken = new Set([...unstartedCalls(ctx, dangling), ...releasedCalls(ctx, dangling, bridge), ...endedCalls(ctx, dangling)]);
  for (const call of dangling) {
    if (!taken.has(call)) continue;
    const result = await bridge.call(call.tool, call.args, call.callId);
    await settle(call, { text: result.text, isError: result.isError, ...(result.hunks ? { hunks: result.hunks } : {}) });
  }
}

/** What a CLI is told of a host call its turn's stop came before: the call was never run. */
export const STOPPED_CALL = 'agentrun: not run: the turn was stopped before this call ran';
/** What it is told of one that had begun when it was stopped, no end of it recorded. */
export const STOPPED_BEGUN_CALL = 'agentrun: stopped: this call had begun when the turn was stopped and may have run; check before repeating it';

/**
 * The answers to the calls a turn a person stopped left dangling, so that no later turn runs one: a call that never
 * reached its intent was not run, and one that had begun may have run. One that made calls of its own had begun, though it
 * has no intent (a tool that `nests`), and its answer names what became of them. A call whose end the records hold is left out: the
 * next turn reads that end back (resumeUnstartedCalls), and nothing of it runs. Nothing is run or asked here.
 */
export function stoppedCalls(ctx: Pick<DriveContext, 'state'>, dangling: readonly DanglingCall[]): { call: DanglingCall; outcome: CallOutcome }[] {
  const [unstarted, ended] = [new Set(unstartedCalls(ctx, dangling)), new Set(endedCalls(ctx, dangling))];
  const text = (call: DanglingCall): string => {
    const own = unstarted.has(call) ? ownCalls(ctx.state(), call.callId) : undefined;
    return own ? `${STOPPED_BEGUN_CALL}${OWN_CALLS}${own}` : unstarted.has(call) ? STOPPED_CALL : STOPPED_BEGUN_CALL;
  };
  return dangling.filter((call) => !ended.has(call)).map((call) => ({ call, outcome: { text: text(call), isError: true } }));
}

const OWN_CALLS = '\nIts own calls: ';

/** What became of the calls that call `callId` made, by tool, each with how many: `mail completed (2), search may have run`. */
function ownCalls(state: SessionState, callId: string): string | undefined {
  const made = new Map<string, number>();
  for (const e of state.effects.values()) {
    if (!e.key.startsWith(`${toolKey(callId)}/`) || !e.name.startsWith('tool.')) continue;
    const how = e.status === 'completed' ? 'completed' : e.status === 'failed' && (e.error?.interrupted !== true || e.error.known === true) ? 'failed' : 'may have run';
    const what = `${e.name.slice('tool.'.length)} ${how}`;
    made.set(what, (made.get(what) ?? 0) + 1);
  }
  return made.size ? [...made].map(([what, n]) => (n > 1 ? `${what} (${n})` : what)).join(', ') : undefined;
}

/** Whether `text` is an answer stoppedCalls gives. */
export const isStoppedAnswer = (text: unknown): boolean =>
  text === STOPPED_CALL || text === STOPPED_BEGUN_CALL || (typeof text === 'string' && text.startsWith(`${STOPPED_BEGUN_CALL}${OWN_CALLS}`));
