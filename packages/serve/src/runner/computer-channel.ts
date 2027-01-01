// The computer call channel on the runner (../computer-channel.ts has the contract). A runner that holds a run answers its
// `computer_call` rows with this: the run's computer as the loop has it (LoopComputer), the row read as a call
// (channelCallOf), and the call run on the computer behind the person's hold (runChannelCall), which answers what the
// computer said and the call's record. The adapter loop writes that record as a computer.call entry, whose commit takes
// the row with the answer. Another loop, or another door to the channel, uses these three as they are.
import type { ComputerClient, HelloResult, PortOpen, Result } from "@parcha/agentrun-computer";
import { type ComputerCallRecord, callRecordOf, unrecorded } from "../computer-calls.js";
import { type ComputerAnswer, type ComputerCall, PORT_OPEN, CHANNEL_METHODS } from "../computer-channel.js";
import { sizedCall } from "../computer-exec.js";
import type { ComputerHold, HeldComputer } from "../workspace/computer-hold.js";
import { within } from "../workspace/computer-reconnect.js";
import type { OwnersOptions } from "../workspace/open-commands.js";
import type { RunComputer } from "../workspace/run-tools.js";
import type { Command } from "./loop-contract.js";

/** A port of the run's computer opened through its provider's tunnel (ClaimComputer.port). */
export type OpenPort = (port: number, signal?: AbortSignal) => Promise<Result<PortOpen>>;

/** The run's computer as the loop drives it: its kind, the client of the computer its claim made and the hello it
 *  connected with, on a desktop or a phone the person's hold on it (workspace/computer-hold.ts), and its provider's
 *  port where it opens one (PORT_OPEN). A browser is none: it speaks CDP, not the protocol. */
export type LoopComputer = {
  readonly kind: "sandbox" | "desktop" | "phone" | "embedded";
  readonly client: ComputerClient;
  readonly hello?: HelloResult;
  readonly hold?: ComputerHold;
  readonly port?: OpenPort;
  /** A phone's: whether it is gone for good, never while its dead connection is made again (RunComputer). A promise where
   *  the computer is the runner's and this is the run's own process (run-child-deps.ts computerHere). */
  readonly lost?: () => boolean | Promise<boolean>;
};

/** The loop's computer for a claim's (computerForClaim's `computer`, `held` and `port`): none for no computer, a
 *  browser, or a machine somebody else made, which the run's own tools alone reach. */
export function loopComputerOf(computer: RunComputer | undefined, held: HeldComputer | undefined, port?: OpenPort): LoopComputer | undefined {
  if (!computer || computer.kind === "browser" || ("machine" in computer && computer.machine)) return undefined;
  return {
    kind: computer.kind,
    client: computer.computer.client,
    ...("hello" in computer ? { hello: computer.hello } : {}),
    ...(held && held.kind === computer.kind ? { hold: held.hold } : {}),
    ...(port ? { port } : {}),
    ...(computer.kind === "phone" && computer.computer.lost ? { lost: computer.computer.lost } : {}),
  };
}

/** A computer_call row's call, or why it is refused (a row the server wrote is always one; a hand-made one may not be):
 *  a protocol method, or PORT_OPEN. */
export function channelCallOf(command: Pick<Command, "body">): ComputerCall | { readonly refused: string } {
  const body = (command.body ?? {}) as { method?: unknown; params?: unknown };
  if (typeof body.method !== "string" || !(CHANNEL_METHODS.includes(body.method) || body.method === PORT_OPEN)) return { refused: `${JSON.stringify(body.method ?? null)} is not supported on the computer call channel.` };
  // The params come as one JSON text (computer-channel.ts callComputer): an object, or none.
  let params: unknown = {};
  if (body.params !== undefined) {
    try {
      params = typeof body.params === "string" ? JSON.parse(body.params) : undefined;
    } catch {
      params = undefined;
    }
  }
  if (!params || typeof params !== "object" || Array.isArray(params)) return { refused: "The call's params are not a JSON object's text." };
  return { method: body.method, params: params as Record<string, unknown> };
}

/** PORT_OPEN's answer: the provider's port, as a call's answer (`{ url, auth }`), or its refusal's code and words. A
 *  computer whose provider opens none is refused unsupported. */
async function portAnswer(computer: LoopComputer, port: unknown, signal: AbortSignal): Promise<ComputerAnswer> {
  if (!computer.port) return { ok: false, error: { code: "unsupported", message: "This run's computer opens no port: only a sandbox, a desktop or a phone its provider made here does, on a provider that declares ports." } };
  const opened = await computer.port(port as number, signal);
  return opened.ok ? { ok: true, value: opened.value } : { ok: false, error: { code: opened.error.code, message: opened.error.message } };
}

/** What one call came to: the computer's answer, the call's record, and when it ended (ms). */
export type ChannelAnswer = { readonly answer: ComputerAnswer; readonly record: ComputerCallRecord; readonly at: number };

const words = (error: unknown): string => (error instanceof Error ? error.message : String(error));
/** Whether `lost` says its computer is gone for good. An answer that fails, or has not come once `signal` aborts, is not
 *  known, and not known is not gone: the runner that holds the computer ends its wait, and its time, on its own. */
const saysLost = async (lost: NonNullable<LoopComputer["lost"]>, signal: AbortSignal): Promise<boolean> => {
  try {
    return (await within(Promise.resolve(lost()), [signal])) === true;
  } catch {
    return false;
  }
};
/** A call the run's end cut answers `aborted` in the end's words: it ran out of no time of its own. */
const cutAnswer = (signal: AbortSignal, ended: AbortSignal | undefined): ComputerAnswer | undefined =>
  ended?.aborted && signal.reason === ended.reason ? { ok: false, error: { code: "aborted", message: words(ended.reason) } } : undefined;

/**
 * Runs `call` on `computer` and answers what came of it; never throws. While a person holds the computer the call waits,
 * as the agent's calls do, and counts as in flight once it runs, so a take asked meanwhile waits for it. `timed` bounds
 * the whole of it (the loop's: callBudgetMs, and the claim's): a wait or a call it cuts answers `timeout`. `ended`, the
 * run's end, cuts it too, answering `aborted`. A call whose client failed answers `gone`. A phone's call that its
 * connection cut, or that came while it is made again, answers `timeout` in the same words: `gone` is for a phone that
 * is lost, which a caller may then let go. The call is no tool call's, so it is recorded on none, and it is the owner's
 * (OwnersOptions): a program it starts outlives this runner's stop in a computer that is kept. On a computer whose hello
 * names a display, an exec.run or a process.start gets it as DISPLAY under the call's own env, so what it starts opens
 * on that screen.
 */
export async function runChannelCall(computer: LoopComputer, call: ComputerCall, timed: AbortSignal, now: () => number = Date.now, ended?: AbortSignal): Promise<ChannelAnswer> {
  const signal = ended ? AbortSignal.any([timed, ended]) : timed;
  const started = performance.now();
  const startedAt = now();
  let answer: ComputerAnswer;
  const asOwner: OwnersOptions = { signal, owners: true };
  let leave: (() => void) | undefined;
  const display = computer.hello?.display;
  const sent = display ? (sizedCall(call, { DISPLAY: display }) as ComputerCall) : call;
  try {
    leave = computer.hold ? await computer.hold.enter(signal) : undefined;
    answer = call.method === PORT_OPEN ? await portAnswer(computer, call.params.port, signal) : ((await unrecorded(() => computer.client.call(sent.method as never, sent.params as never, asOwner))) as ComputerAnswer);
    // A client answers its signal's abort with an error answer of its own (the daemon client's), never a throw: the same
    // `timeout` as a wait the signal cut.
    if (!answer.ok && signal.aborted) answer = cutAnswer(signal, ended) ?? { ok: false, error: { code: "timeout", message: `the call did not end in time: ${words(signal.reason)}` } };
  } catch (error) {
    answer = signal.aborted
      ? cutAnswer(signal, ended) ?? { ok: false, error: { code: "timeout", message: leave || !computer.hold ? `the call did not end in time: ${words(signal.reason)}` : `a person held the run's computer for the whole of the call's time: ${words(signal.reason)}` } }
      : { ok: false, error: { code: "gone", message: words(error) } };
  } finally {
    leave?.();
  }
  if (!answer.ok && answer.error.code === "gone" && computer.lost && !(await saysLost(computer.lost, signal))) answer = { ok: false, error: { code: "timeout", message: answer.error.message } };
  return { answer, record: callRecordOf(call.method, call.params, answer, performance.now() - started, startedAt), at: now() };
}
