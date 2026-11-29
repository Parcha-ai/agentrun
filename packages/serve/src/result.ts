// A tool's result for the model: its blocks under `output`, the key pi-durable reads (a result without it reaches the
// model empty, with no error).
import type { ToolExecutionResult } from "@earendil-works/pi-durable";

/** A block of a result for the model: text, or an image as pi-ai's `ImageContent`. */
export type ModelBlock = { readonly type: "text"; readonly text: string } | { readonly type: "image"; readonly data: string; readonly mimeType: string };

/** `blocks` under `output`, with any other fields of the result. */
export const forModelBlocks = (blocks: readonly ModelBlock[], fields: Omit<ToolExecutionResult, "output"> = {}): ToolExecutionResult =>
  ({ ...fields, output: blocks }) as unknown as ToolExecutionResult;

/** `text` under `output`, with any other fields of the result. */
export const forModel = (text: string, fields: Omit<ToolExecutionResult, "output"> = {}): ToolExecutionResult => forModelBlocks([{ type: "text", text }], fields);

/** The key of a tool's value for programs in its result's `details`, which the model never reads: what a call nested in
 *  a script or tools_call is answered (meta-tools.ts scriptValue), its text the fallback where a tool sets none. serve's
 *  own tools set it on their pi result (web_search its Search, web_fetch its page) and hostToolOf answers it as the
 *  HostTool's `structured`; pi's adapter keeps a host tool's `structured` under it on a nested call's result (piNested). */
export const TOOL_VALUE = "agentrun.value";

/** `value` as a result's `details`, under TOOL_VALUE. */
export const valueDetails = <T>(value: T): { readonly [TOOL_VALUE]: T } => ({ [TOOL_VALUE]: value });
