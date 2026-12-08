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
const DROPPED = Symbol("dropped");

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
function itemLeftOut(item: unknown, counts: { reasoning: number; images: number; files: number }): unknown {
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
