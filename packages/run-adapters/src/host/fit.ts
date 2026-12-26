// A Responses body made to fit the model proxy's bound on what it sends. Written for AgentRun.
//
// A harness on the Responses API (Codex) sends its whole conversation with every request, and two kinds of item grow it
// without the provider counting them toward the model's context, so the harness's own compaction, which watches that
// count, never starts: each reasoning item's encrypted content (some 20 bytes a reasoning token: a long run at high effort
// carries megabytes of it), and an image's or a file's base64 (a screenshot is a megabyte, billed as a thousand tokens).
// A run of a couple of hundred requests grows past the bound and every later request is refused, so the run fails.
//
// Fitting leaves those out of the oldest part of the conversation only, never anything the model wrote or read as words:
// each reasoning item there is dropped (the API takes an input without an earlier reasoning item, its function call
// keeping its id), and each image's and file's data there is replaced by a line that says so. The newest eighth of the
// input is never touched, nor any item of another kind. The part is the input's first FIT_BLOCK items, or a whole
// multiple of them, the fewest that fit: counted from the conversation's start, it ends at the same item however many
// items the conversation has appended since, so successive requests leave the same items out until one no longer fits
// and the part grows by a block. Their prefix stays the same, and a later request's bound on its bill
// (responsesInputAfter) and the provider's cache still hold across them.
//
// The other bound is the model's window. A code-mode script says itself how much it prints, and Codex looks at its
// conversation's size only once the script's output is in it: one large output takes the request for the summary past the
// window (fitResponsesResults).
import { boundTo } from "../process/tools.js";

/** The line an image's data is replaced by, in an item fitting left out. */
export const IMAGE_LEFT_OUT = "[an image from earlier in this conversation was left out to keep the request within its size limit]";
/** The line a file's data is replaced by, in an item fitting left out. */
export const FILE_LEFT_OUT = "[a file from earlier in this conversation was left out to keep the request within its size limit]";

/** The steps the part fitting looks at grows by, in input items. */
export const FIT_BLOCK = 32;

/** What fitting left out of a body: the reasoning items it dropped, the images and files whose data it replaced, and how
 *  many of the input's first items it looked at. */
export interface FitReport {
  readonly reasoning: number;
  readonly images: number;
  readonly files: number;
  readonly items: number;
  /** The body's bytes before and after. */
  readonly before: number;
  readonly after: number;
}

const plain = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const bytesOf = (body: unknown): number => Buffer.byteLength(JSON.stringify(body), "utf8");
export const DROPPED = Symbol("dropped");

/** A part of an item's content or of a tool's output, with its data left out: an image's data URL or a file's data, as a
 *  line of text; anything else as it is. */
function partLeftOut(part: unknown, counts: { images: number; files: number }): unknown {
  if (!plain(part)) return part;
  if (part.type === "input_image" && typeof part.image_url === "string" && part.image_url.startsWith("data:")) {
    counts.images++;
    return { type: "input_text", text: IMAGE_LEFT_OUT };
  }
  if (part.type === "input_file" && typeof part.file_data === "string") {
    counts.files++;
    return { type: "input_text", text: FILE_LEFT_OUT };
  }
  return part;
}

/** An input item with what fitting leaves out left out: DROPPED for a reasoning item; an image or a file, the item itself
 *  or a part of its content or of a tool's output, as a line of text; any other item as it is. */
export function itemLeftOut(item: unknown, counts: { reasoning: number; images: number; files: number }): unknown {
  if (!plain(item)) return item;
  if (item.type === "reasoning") {
    counts.reasoning++;
    return DROPPED;
  }
  const whole = partLeftOut(item, counts);
  if (whole !== item) return { role: "user", content: [whole] };
  let out: Record<string, unknown> = item;
  if (Array.isArray(item.content)) out = { ...out, content: item.content.map((part) => partLeftOut(part, counts)) };
  if ((item.type === "function_call_output" || item.type === "custom_tool_call_output") && Array.isArray(item.output)) out = { ...out, output: item.output.map((part) => partLeftOut(part, counts)) };
  return out;
}

/**
 * `body` (a Responses request) fitted within `max` bytes: as it is, with no report, when it fits; else with the reasoning
 * items, images and files of its first FIT_BLOCK items, or the fewest whole multiple of them that makes it fit, left
 * out, never in its newest eighth, and what was left out. Undefined when it does not fit with all but its newest eighth
 * left out, or when its input is not a list.
 */
export function fitResponsesBody(body: Record<string, unknown>, max: number): { body: Record<string, unknown>; report?: FitReport } | undefined {
  const before = bytesOf(body);
  if (before <= max) return { body };
  const input = body.input;
  if (!Array.isArray(input)) return undefined;
  const most = input.length - Math.ceil(input.length / 8);
  if (most <= 0) return undefined;
  // Whole blocks, then (when the last block would reach into the newest eighth) all but the newest eighth.
  const ends: number[] = [];
  for (let end = FIT_BLOCK; end < most; end += FIT_BLOCK) ends.push(end);
  ends.push(most);
  // One pass over the part that may be left out: each item read once, with what leaving it out saves (its bytes and its
  // comma for a dropped item; the difference for one whose data became a line). The body's bytes with the first `end`
  // items left out are `before` less what they save, so the boundary is found with no prefix built or measured again,
  // and only each boundary's figures are kept, however many items the input holds.
  const lighter: unknown[] = [];
  const running = { reasoning: 0, images: 0, files: 0 };
  let total = 0;
  let next = 0;
  let end: number | undefined;
  let counts = running;
  for (let i = 0; i < most && end === undefined; i++) {
    const item = input[i];
    const light = itemLeftOut(item, running);
    lighter.push(light);
    if (light !== item) total += light === DROPPED ? bytesOf(item) + 1 : bytesOf(item) - bytesOf(light);
    if (i + 1 === ends[next]) {
      next++;
      if (total > 0 && before - total <= max) {
        end = i + 1;
        counts = { ...running };
      }
    }
  }
  if (end === undefined) return undefined;
  const fitted = { ...body, input: [...lighter.filter((item) => item !== DROPPED), ...input.slice(end)] };
  const after = bytesOf(fitted);
  // The running figure is exact (JSON.stringify writes an array as its items and commas); measured once all the same.
  if (after > max) return undefined;
  return { body: fitted, report: { ...counts, items: end, before, after } };
}

/** The input items that answer the model's calls. */
export const isResult = (item: unknown): item is Record<string, unknown> => plain(item) && (item.type === "function_call_output" || item.type === "custom_tool_call_output");
/** The input items the model said: what follows the last of them is new since its last answer. */
export const isSaid = (item: unknown): boolean => plain(item) && (item.type === "reasoning" || item.type === "function_call" || item.type === "custom_tool_call" || item.role === "assistant");

/**
 * `body` (a Responses request) with the results that follow the model's last answer held to `max` characters together: as
 * it is when they are within it; else the longest cut to one length, each at its start with the line a result cut to its
 * window ends with (boundTo), and every shorter one whole. Nothing else is touched.
 */
export function fitResponsesResults(body: Record<string, unknown>, max: number): Record<string, unknown> {
  const input = body.input;
  if (!Array.isArray(input)) return body;
  const since = input.findLastIndex(isSaid) + 1;
  const lengths: number[] = [];
  /** `output` with each of its texts through `change`. */
  const texts = (output: unknown, change: (text: string) => string): unknown => {
    if (typeof output === "string") return change(output);
    if (!Array.isArray(output)) return output;
    return output.map((part) => (plain(part) && typeof part.text === "string" ? { ...part, text: change(part.text) } : part));
  };
  const results = input.slice(since).filter(isResult);
  for (const item of results) texts(item.output, (text) => (lengths.push(text.length), text));
  if (lengths.reduce((sum, length) => sum + length, 0) <= max) return body;
  // The one length: each text shorter than an even share of what is left leaves the rest of its share to the longer ones.
  let left = max;
  let each = 0;
  lengths.sort((a, b) => a - b);
  for (const [i, length] of lengths.entries()) {
    each = Math.floor(left / (lengths.length - i));
    if (length > each) break;
    left -= length;
  }
  return { ...body, input: input.map((item, i) => (i >= since && isResult(item) ? { ...item, output: texts(item.output, (text) => boundTo(text, each).text) } : item)) };
}
