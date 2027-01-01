// The offload tool's name, words and setting, read by the tool table, the tool list and the label apart from the code that
// runs it.
import type { ComputerIntervalRow } from "./store/index.js";
import type { OffloadSize } from "./workspace/offload-computer.js";

export const OFFLOAD_TOOL = "offload";
/** The second computer's label's value (RUN_ROLE_LABEL), and its interval row's kind. */
export const OFFLOAD = "offload";
/** The longest a second computer lives: its provider ends it then, whatever became of this server. */
export const OFFLOAD_LIFE_MS = 60 * 60_000;
/** What its interval row's provider id starts with until its provider named it: whether there is one isn't known yet. */
export const OFFLOAD_MAKING = "making:";
/** How long the computer of `row` lived, in ms, an open one up to `at`: an open second one no further than the longest it
 *  lives; an ended one's row has that end already. */
export function livedMsOf(row: Pick<ComputerIntervalRow, "kind" | "startedAt" | "endedAt">, at: number): number {
  const end = row.endedAt ?? (row.kind === OFFLOAD ? Math.min(at, row.startedAt + OFFLOAD_LIFE_MS) : at);
  return Math.max(0, end - row.startedAt);
}
/** The part of that the run is billed for, in ms: what its claims booked. The one reading of it, for the run's usage lines
 *  (a quantity less its unheld part) and for what a host is told of a second computer. */
export const heldMsOf = (row: Pick<ComputerIntervalRow, "kind" | "startedAt" | "endedAt" | "bookedMs">, at: number): number => Math.min(livedMsOf(row, at), row.bookedMs);
/** The operator's switch: `1` on, anything else off. Who may have one is the launch hook's host's to say (offload-check.ts). */
export const OFFLOAD_ENV = "AGENTRUN_OFFLOAD";
export const offloadOn = (env: NodeJS.ProcessEnv | undefined): boolean => env?.[OFFLOAD_ENV] === "1";
export const OFFLOAD_NOT_HERE = "A second computer isn't available to this run.";
export const OFFLOAD_NEEDS_BASH = "it runs any command, so it needs bash allowed for this run with no approval and no rule on its commands. Nothing was copied and no computer was made.";
export const OFFLOAD_NOT_PAIRED = "this run works on a person's own computer, and nothing of it is copied to another one. Run the command here.";

/** The folder of the run's own what comes back is written to. */
export const OFFLOAD_DIR = "offload";
/** The most asked files or folders one call brings back. */
export const OFFLOAD_FILES = 20;
export const OFFLOAD_SUMMARY = `Run one heavy command on a second, bigger computer: { command, size: 4 | 8 | 16, folder?, files? } -> its exit code, the end of its output, and the whole log and the files asked for under ${OFFLOAD_DIR}/`;
export const OFFLOAD_DESCRIPTION = `Run one heavy command (a test suite, a build) on a second, bigger computer beside yours, and wait for it.
Usually: { "size": 16, "command": "pnpm install && pnpm test" }.
The git repository your folder is in is copied there first: files git tracks and new ones, with your uncommitted changes. What git ignores stays behind, so install dependencies in the command. Git's history goes along, with whatever was ever committed. Files that may hold secrets (.env, keys, .npmrc) stay behind too, and you are told which. The computer has none of your keys and is gone once the command ends, so nothing it changes comes back but what you name in files. In the command, AGENTRUN_CPUS and AGENTRUN_MEMORY_MB say that computer's size; a large Node program (a type check, a build) can run out of memory there unless you set NODE_OPTIONS=--max-old-space-size to a number of MB below AGENTRUN_MEMORY_MB.
You get the exit code and the end of the output; the whole log is saved under ${OFFLOAD_DIR}/ in your folder. It lives an hour at most, one at a time. Its time is billed to this run beside your own computer's, so use it for work that is slow here. If it is lost, the command is not run again: you are told.
To show the person a picture, bring it back with files and put ![what it shows](its path) in the answer.`;

/** One call of it, as its runner reads it. */
export type Keep = { name: string; minutes: number; because: string };
export type OffloadAsk = ({ readonly size: OffloadSize; readonly keep?: never } | { readonly keep: Keep; readonly size?: never }) & { readonly command: string; readonly folder?: string; readonly files: readonly string[] };
