// The codes a workflow run failed at a code node ends with, each in its own words: `code_node_failed`, a code node that
// did not run to an outcome in its engine (runner/code-wasm.ts CodeNodeFailed: past its time or its memory, too large a
// state or result), and `code_nodes_off`, which runs that ended before every server ran code nodes still carry. The
// run's error is the code in those words (store-view.ts errorOfRow), so a person reads which step stopped and why, not
// only that the run failed.

/** The code a run ended with, before every server ran code nodes, when it reached one on a runner that ran none. Read
 *  from older runs' ends; no run ends with it now. */
export const CODE_NODES_OFF_CODE = "code_nodes_off";

/** The code a run fails with when a code node did not run to an outcome in its engine (runner/code-wasm.ts
 *  CodeNodeFailed: past its time or its memory, too large a state or result, an engine that failed). */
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
