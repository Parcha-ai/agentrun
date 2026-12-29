// The names of the three host tools over a run's own tools (runner/meta-tools.ts), apart from them so the gate reads them
// without loading a script sandbox. They are the kernel's, with the one predicate that offers them.
export { CODEMODE, META_TOOLS, TOOLS_CALL, TOOLS_SEARCH } from "@parcha/agentrun-kernel";

/** The key of the one call tools_call makes (NestedCalls): its id is `<tools_call's id>/call`. */
export const TOOLS_CALL_KEY = "call";

/** Whether code reads call `callId`'s answer, not the model: a call nested in another (its id is `<outer id>/<key>`) by a
 *  script or a learned workflow. tools_call's hands its answer to the model as it is. */
export function readByCode(callId: string | undefined): boolean {
  const at = callId?.lastIndexOf("/") ?? -1;
  return at > 0 && callId!.slice(at + 1) !== TOOLS_CALL_KEY;
}
