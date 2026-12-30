// The offload tool's name, words and setting, read by the tool table, the tool list and the label apart from the code that
// runs it.
import type { OffloadSize } from "./workspace/offload-computer.js";

export const OFFLOAD_TOOL = "offload";
/** The workspaces whose runs may take a second computer, by id, separated by commas. Unset or empty: none. */
export const OFFLOAD_WORKSPACES_ENV = "AGENTRUN_OFFLOAD_WORKSPACES";
const listed = (env: NodeJS.ProcessEnv | undefined): string[] => (env?.[OFFLOAD_WORKSPACES_ENV] ?? "").split(",").map((one) => one.trim()).filter(Boolean);
/** Whether any workspace of this server has it. */
export const offloadAnywhere = (env: NodeJS.ProcessEnv | undefined): boolean => listed(env).length > 0;
/** Whether runs of `workspace` have it. */
export const offloadFor = (env: NodeJS.ProcessEnv | undefined, workspace: string | null | undefined): boolean => typeof workspace === "string" && listed(env).includes(workspace);
export const OFFLOAD_NOT_HERE = "A second computer isn't available to this run.";

/** The folder of the run's own what comes back is written to. */
export const OFFLOAD_DIR = "offload";
/** The most asked files or folders one call brings back. */
export const OFFLOAD_FILES = 20;
export const OFFLOAD_SUMMARY = `Run one heavy command on a second, bigger computer: { command, size: 4 | 8 | 16, folder?, files? } -> its exit code, the end of its output, and the whole log and the files asked for under ${OFFLOAD_DIR}/`;
export const OFFLOAD_DESCRIPTION = `Run one heavy command (a test suite, a build) on a second, bigger computer beside yours, and wait for it.
Usually: { "size": 16, "command": "pnpm install && pnpm test" }.
The git repository your folder is in is copied there first: files git tracks and new ones, with your uncommitted changes. What git ignores stays behind, so install dependencies in the command. Files that may hold secrets (.env, keys, .npmrc) stay behind too, and you are told which. The computer has none of your keys and is gone once the command ends, so nothing it changes comes back but what you name in files.
You get the exit code and the end of the output; the whole log is saved under ${OFFLOAD_DIR}/ in your folder. It lives an hour at most, one at a time. Its time is billed to this run beside your own computer's, so use it for work that is slow here. If it is lost, the command is not run again: you are told.`;

/** One call of it, as its runner reads it. */
export type OffloadAsk = { readonly command: string; readonly size: OffloadSize; readonly folder?: string; readonly files: readonly string[] };
