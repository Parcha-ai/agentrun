// A workflow's `code` node reached on a runner that runs none (CODE_NODES_ENV unset, no --allow-code-nodes): the step's
// refusal, and the run's end that says so. The run's error is `code_nodes_off` in the refusal's words (store-view.ts
// errorOfRow), so a person reads which step did not run and how to turn code nodes on, not only that the run failed. A
// code node that did not run to an outcome on its sandbox ends the same way, as `code_node_failed` in its own words.
import { CODE_NODES_ENV } from "../runnable.js";

/** The code a run fails with when a runner that runs no code nodes reached one. */
export const CODE_NODES_OFF_CODE = "code_nodes_off";

/** A `code` node reached on a runner that runs none: the run-start check refuses such a run, and this refuses the step
 *  itself, so a run that got past that check (a server and a runner set differently) never runs the code. */
export class CodeNodesOff extends Error {
  readonly code = CODE_NODES_OFF_CODE;
  /** `why`: the words of a run whose code nodes have no sandbox to run in (runner/code-sandbox.ts), in place of the
   *  default, which names the in-process escape hatch. */
  constructor(readonly label: string, why?: string) {
    super(why ?? `This runner runs no code nodes, so the step "${label}" did not run: start the server and its runner with --allow-code-nodes (or ${CODE_NODES_ENV}=1) to run them.`);
    this.name = "CodeNodesOff";
  }
}

/** The code a run fails with when a code node did not run to an outcome on its sandbox (runner/code-sandbox.ts
 *  CodeNodeFailed: stopped at its time limit, no node, too large a state or result, a sandbox call that failed). */
export const CODE_NODE_FAILED_CODE = "code_node_failed";
/** The codes a run failed at a code node ends with, each in its own words (store-view.ts errorOfRow). */
export type CodeNodeEndCode = typeof CODE_NODES_OFF_CODE | typeof CODE_NODE_FAILED_CODE;
const CODE_NODE_END_CODES: readonly CodeNodeEndCode[] = [CODE_NODES_OFF_CODE, CODE_NODE_FAILED_CODE];

/** The summary of a run failed at a code node: its code, then the words. */
export const codeNodeEnd = (code: CodeNodeEndCode, words: string): string => `${code}: ${words}`;
/** The code and words of a summary codeNodeEnd wrote, or undefined for any other (store-view.ts errorOfRow). */
export const codeNodeEndOf = (summary: string | null | undefined): { readonly code: CodeNodeEndCode; readonly message: string } | undefined => {
  if (typeof summary !== "string") return undefined;
  const code = CODE_NODE_END_CODES.find((one) => summary.startsWith(`${one}: `));
  return code === undefined ? undefined : { code, message: summary.slice(code.length + 2) };
};
