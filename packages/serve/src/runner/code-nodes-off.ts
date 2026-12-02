// A workflow's `code` node reached on a runner that runs none (CODE_NODES_ENV unset, no --allow-code-nodes): the step's
// refusal, and the run's end that says so. The run's error is `code_nodes_off` in the refusal's words (store-view.ts
// errorOfRow), so a person reads which step did not run and how to turn code nodes on, not only that the run failed.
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

const CODE_NODES_OFF_END = `${CODE_NODES_OFF_CODE}: `;
/** The summary of a run failed at a refused code node: the code, then the refusal's words. */
export const codeNodesOffEnd = (words: string): string => `${CODE_NODES_OFF_END}${words}`;
/** The words of a summary codeNodesOffEnd wrote, or undefined for any other (store-view.ts errorOfRow). */
export const codeNodesOffMessage = (summary: string | null | undefined): string | undefined =>
  typeof summary === "string" && summary.startsWith(CODE_NODES_OFF_END) ? summary.slice(CODE_NODES_OFF_END.length) : undefined;
