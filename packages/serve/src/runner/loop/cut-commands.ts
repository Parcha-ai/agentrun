// What became of the commands a stopping runner ended in its run's computer (workspace/open-commands.ts), kept on the
// run's root by the call each was of, and what a later claim tells the model of such a call: what is known of its end, in
// place of "it may or may not have taken effect". Written in the run's release, under the claim that made the calls; a
// command nobody saw end is looked for once more by the claim that takes the computer back, before its model is told
// anything (lookAtLeftCommands). A call with no entry, or with a command whose end is still not known, keeps the words for
// an outcome not known.
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { type Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import type { CutCommand, LeftCommand, LeftEnd } from "../../workspace/open-commands.js";
import { KINDS } from "../journal-kinds.js";

/** One command (KINDS.commandCut). `ended` as CutCommand says it; absent, nobody saw it end: `left` names it then, where
 *  the daemon had named it, for the claim that takes its computer back. An entry with both is what that claim found
 *  (`left` as the first one has it), in place of the first. `killed`: the runner that left it had sent it KILL; in what the
 *  claim found, that is what ended it. */
export interface CutCommandData {
  readonly callId: string;
  readonly ranMs: number;
  readonly ended?: "stopped" | "itself";
  readonly exitCode?: number;
  readonly left?: LeftCommand;
  readonly killed?: true;
}
type Entries = readonly { readonly kind: string; readonly data?: unknown }[];

const keep = async (harness: Pick<Harness, "commit">, rows: readonly CutCommandData[], context: Context): Promise<void> => {
  if (rows.length === 0) return;
  await harness.commit(async (tx) => {
    for (const data of rows) await tx.appendEntry(ROOT_CONVERSATION_ID, { kind: KINDS.commandCut, data: data as unknown as JsonValue });
  }, context);
};

/** Keeps `cut` on the run's root, in one commit: the commands of a call of the run's, none of any other. */
export async function keepCutCommands(harness: Pick<Harness, "commit">, cut: readonly CutCommand[]): Promise<void> {
  await keep(harness, cut.flatMap(({ call, on, id, pid, at, ranMs, ended, exitCode, killed }): CutCommandData[] => {
    if (call === undefined) return [];
    if (!ended) return [{ callId: call, ranMs, ...(on === undefined || id === undefined || pid === undefined ? {} : { left: { on, id, pid, at }, ...(killed ? { killed } : {}) }) }];
    return [{ callId: call, ranMs, ended, ...(exitCode === undefined ? {} : { exitCode }) }];
  }), BACKGROUND_CONTEXT);
}

const nameOf = ({ on, id, pid, at }: LeftCommand): string => JSON.stringify([on, id, pid, at]);
/** The commands `entries` hold, each as the last entry on it says. */
function commandsOf(entries: Entries): CutCommandData[] {
  const commands: CutCommandData[] = [];
  for (const { kind, data } of entries) {
    if (kind !== KINDS.commandCut) continue;
    const one = data as CutCommandData;
    const known = one.left ? commands.findIndex(({ left }) => left && nameOf(left) === nameOf(one.left!)) : -1;
    if (known < 0) commands.push(one);
    else commands[known] = one;
  }
  return commands;
}

/** Looks (`look`, OpenCommands.look) for the commands of the root's `entries` whose end nobody saw, and keeps what it found
 *  of them. Whether anything was kept. */
export async function lookAtLeftCommands(harness: Pick<Harness, "commit">, entries: Entries, look: (left: readonly LeftCommand[]) => Promise<readonly LeftEnd[]>, context: Context): Promise<boolean> {
  const open = commandsOf(entries).filter((one): one is CutCommandData & { readonly left: LeftCommand } => one.ended === undefined && one.left !== undefined);
  if (open.length === 0) return false;
  const found = await look(open.map(({ left }) => left));
  const rows = open.flatMap((one, n): CutCommandData[] => {
    const { ended, exitCode } = found[n] ?? {};
    const { killed, ...left } = one;
    // Gone with no exit code after the KILL of the runner that left it: that ended it.
    if (killed && ended === "itself" && exitCode === undefined) return [{ ...left, ended: "stopped", killed }];
    return ended ? [{ ...left, ended, ...(exitCode === undefined ? {} : { exitCode }) }] : [];
  });
  await keep(harness, rows, context);
  return rows.length > 0;
}

const seconds = (ms: number): string => {
  const s = Math.max(1, Math.round(ms / 1_000));
  return s === 1 ? "1 second" : `${s} seconds`;
};

/** What the model is told of a call by the root's `entries`: undefined where nothing is known of it, or where a command of
 *  it was not seen to end. The host's own words alone, never what a command said. */
export function cutWordsOf(entries: Entries): (callId: string) => string | undefined {
  const commands = commandsOf(entries);
  // A call that waited for a computer no provider had: none was made, so none of its steps there was sent.
  const refused = new Set(entries.flatMap(({ kind, data }) => (kind === KINDS.computerRefused ? ((data as { calls?: readonly string[] }).calls ?? []) : [])));
  return (callId) => {
    const its = commands.filter((one) => one.callId === callId);
    if (its.length === 0 && refused.has(callId)) return "interrupted: no computer could be started for this call then, so nothing it was to do in the computer was done. Run it again if it is still needed.";
    if (its.length === 0 || its.some(({ ended }) => ended === undefined)) return undefined;
    const stopped = its.filter(({ ended }) => ended === "stopped");
    const after = "What it had done by then is done: look at that before you run it again.";
    // Ended by a later claim.
    if (stopped.some(({ left, killed }) => left && !killed)) return `interrupted: the server running this command had to stop. The command still ran when the next server took over, which ended it before it was finished. Nothing of it runs any more. ${after}`;
    // Not seen to end by the runner that ended it: how long it ran is not known, since its computer may have stood still meanwhile.
    const ran = stopped.some(({ left }) => left) ? "" : ` after ${seconds(Math.max(...stopped.map(({ ranMs }) => ranMs)))},`;
    if (stopped.length > 0) return `interrupted: the server running this command had to stop, so it ended the command${ran} before it was finished. Nothing of it runs any more. ${after}`;
    const unread = "The server running it had to stop before its output was read, so the output is not here. Look at what it did before you run it again.";
    // No exit code: a signal ended it, none of a runner's (its computer ran out of memory, say). One a later claim found may
    // have ended after its server did.
    if (its.some(({ exitCode }) => exitCode === undefined)) return `this command ended before ${its.some(({ left }) => left) ? "the next server took over" : "the server running it stopped"}, without an exit code: something else may have cut it short. ${unread}`;
    return `this command ended by itself with exit code ${its.at(-1)!.exitCode}: it was not interrupted, and what it changed stands. ${unread}`;
  };
}
