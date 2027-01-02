import { packSize, PACK_MISSING } from "./workspace/packed-folder.js";
// The line every harness's system prompt starts with: today's date in the run's time zone, and where the run works. A
// model knows only the date its training ended, so a question about "the latest" release is answered from then unless the
// run says what day it is. One line for every harness, made as each claim opens. pi re-makes its system prompt at each
// open; Codex adds its own current date to each turn's context; claude-agent's CLI resends the prompt recorded at the
// session's first request, so its harness tells a later day in that day's first turn (run-adapters-claude-agent
// harness.ts dateLine).
//
// The line carries no hour: it changes once a day, so a prompt cache holds within the day. The hour comes from the
// model's clock tool or a trigger's own line (triggers.ts inputOf).
import { SERVER_NOTE_LABEL } from "@parcha/agentrun-kernel/kernel/cap";
import { validZone } from "./trigger-adapter.js";
import { TRIGGER_ADAPTERS } from "./trigger-adapters.js";
import { INPUTS_DIR, OUTPUTS_DIR } from "./inputs-dir.js";
import type { MachineFolders } from "./workspace/machine-disk.js";
import { RUN_FOLDER_ENV, type RunPlaces } from "./workspace/run-places.js";

/** A zone this server's ICU knows, else UTC. */
const known = (zone: string | undefined): string => (zone !== undefined && validZone(zone) ? zone : "UTC");

/** This server's zone (TZ), UTC when that is not one ICU knows. */
export const serverZone = (): string => known(Intl.DateTimeFormat().resolvedOptions().timeZone);

/** `at`'s day as a person in `zone` reads it ("Sunday 15 November 2026"); an unknown zone reads as UTC. */
export function dayIn(at: Date, zone: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: known(zone), weekday: "long", day: "numeric", month: "long", year: "numeric" })
    .format(at)
    .replace(",", "");
}

/** The zone a run's day is told in: its trigger's when a schedule started it, else this server's (TZ), else UTC. */
export async function runZone(
  store: { triggers: { get(id: string): Promise<{ source: unknown } | undefined | null> } },
  origin?: { kind: string; trigger_id?: string },
): Promise<string> {
  if (origin?.kind === "trigger" && origin.trigger_id !== undefined) {
    const row = await store.triggers.get(origin.trigger_id);
    const source = row?.source as { kind?: string } | undefined;
    const zone = source?.kind === undefined ? undefined : TRIGGER_ADAPTERS.find((a) => a.id === source.kind)?.zone?.(source as never);
    if (zone !== undefined) return known(zone);
  }
  return serverZone();
}

/** The date alone for a workflow node, which need not have a workspace. */
export function dayLine(now: Date, zone: string = serverZone()): string {
  const named = known(zone);
  return `Today is ${dayIn(now, named)} (${named}).`;
}

/**
 * What an agent is told of the folder it works in, and where the run's files are: the lead in its environment line, a
 * sub-agent as it starts. One text for both, so a change of the rule is a change here.
 */
export const folderWords = (folder?: string, machine?: MachineFolders, places?: RunPlaces): string =>
  places
    ? `you start in your own folder, ${places.cwd}, and file paths are relative to it. It stays between runs${places.alone ? ". For this turn your computer has that folder alone mounted: the rest of the workspace is not there" : places.cwd === places.root ? "" : `, and the whole workspace at ${places.root} is yours to use`}. Put files that are only about this run in ${places.run} (in commands $${RUN_FOLDER_ENV}). The report and the files you hand to a person go there too, and files you are given are in ${places.run}/${INPUTS_DIR}. If you work on a repository, use its checkout in ${places.run}, and push what should outlast this run. Other runs may read and change the same files while you work. The last one to write a file wins, so where several runs add to a list, write a file of your own beside theirs. Keep databases and lock files in ${places.run}; they don't work between runs. Don't write passwords or keys into files.`
    : machine
    ? `you work on a computer that is there before and after this run. Its folder ${machine.folder} is your working directory, and file paths are relative to it: what you change in it stays there. Your own files of this run are in ${machine.files}, outside it, so give their absolute paths. Files you are given are in ${machine.files}/${INPUTS_DIR}. Put a file the user should get in ${machine.files}/${OUTPUTS_DIR}: it is copied out when your turn ends.`
    : folder === undefined
    ? "your workspace is your working directory, and file paths are relative to it."
    : `your workspace is your working directory, ${folder}, and file paths are relative to it. Only files under ${folder} are the run's files: save what the run keeps there, not in your home directory.`;

/**
 * The environment line on `now`'s day in `zone` (default: this server's zone, UTC when that is not valid). `folder`, the
 * run's folder by its absolute name, is told when the shell's home is elsewhere (a computer's own home, such as /work), so
 * a file the run keeps is written in the folder rather than in the home directory, where no one reads it. `machine`: the
 * two folders of a run on a machine's own disk (workspace/machine-disk.ts), in place of the one. `places`: the folders of a
 * run that starts in its agent's folder (workspace/run-places.ts).
 */
export function environmentLine(now: Date = new Date(), zone: string = serverZone(), folder?: string, machine?: MachineFolders, places?: RunPlaces, packed?: { missing: boolean }): string {
  return `${dayLine(now, zone)} You are running on AgentRun; ${folderWords(folder, machine, places)}${packed ? ` Files are saved only at the next rest or end of the run, up to ${packSize()}. A computer with a disk saves them immediately.${packed.missing ? " " + PACK_MISSING : ""}` : ""}`;
}

/**
 * What a sub-agent of the run is told as it starts, where its harness gives it a system prompt of its own (Claude Code's;
 * Codex gives its sub-agents the run's instructions, pi's have the environment line): that prompt has no environment
 * line, and names the run's folder only by its path on the runner (`alias`).
 */
export const subagentFolderNote = (folder: string, alias: string, places?: RunPlaces): string =>
  `${SERVER_NOTE_LABEL}you work where the agent that started you works, and what it was told of that holds for you: ${folderWords(folder, undefined, places)} Your environment names ${folder} by another path, ${alias}, which a command may not find: write ${folder} instead, in commands too.`;
