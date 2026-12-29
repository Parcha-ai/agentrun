// A paid call's input leaves as JSON, and what writes it (fal's submit, the MCP SDK's send) runs after the call is held,
// a few frames deeper than any check before it. An input nested so deeply that JSON.stringify runs out of stack there (a
// RangeError) would throw after the hold with nothing sent, and be booked as a call that may have left. So a paid call's
// input is written before its hold, with nesting to spare for the writing that follows, and refused as the caller's
// when it can't be.
import { jsonKey } from "./fal-shown.js";

/** The levels of nesting a sendable input leaves spare: the writing after the hold runs deeper in the stack than the
 *  check (the MCP SDK's send, about 70 levels deeper on Node 24), and each level spare is stack it has to spare. */
export const SENDABLE_SPARE_LEVELS = 512;

/** Why an MCP call whose arguments are nested too deeply to send as JSON is refused (mcp-gateway.ts, a priced or metered
 *  call): it can't be sent. */
export const MCP_ARGS_TOO_DEEP = "its arguments are nested too deeply to send as JSON. Send them as the tool's input schema describes them. Nothing was sent.";

/** `value` as the JSON text that is sent, or undefined when it can't be written with `spare` levels of nesting to spare
 *  (JSON.stringify's RangeError). A caller that sends this exact text, written by nothing after it, spares none. */
export function sendableJson(value: unknown, spare = SENDABLE_SPARE_LEVELS): string | undefined {
  let spared: unknown = value;
  for (let level = 0; level < spare; level++) spared = [spared];
  return spare > 0 && jsonKey(spared) === undefined ? undefined : jsonKey(value);
}
