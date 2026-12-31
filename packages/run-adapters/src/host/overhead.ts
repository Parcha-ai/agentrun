// The input a provider bills for a request beyond the bytes of its body, by the provider's API: one place for the figures
// and their sources, used by the model proxy's policies and by a host that bounds a request it sends itself. Written for
// AgentRun.
//
// A request's input can never be more tokens than its body's UTF-8 bytes (`inputTokensMaxOf`), except for what the
// provider adds or bills by another measure: a prompt it adds itself when tools are present, and images, which it bills by
// their area after it resizes them, not by their bytes. An image is counted at what the routed model's provider bills it
// as by its size (Anthropic's, OpenAI's or Google's rule; the most of the three for another provider), in place of the
// bytes its data takes in the body: a screenshot's base64 is a megabyte, and Claude bills it as some 1,200 tokens. Each
// figure is the largest the provider documents for any current model, so no model is undercounted. On the Responses API
// the text a body carries for the model to read as it is counts at its own bytes, not its JSON-escaped ones
// (`responsesEscapedBytes`).
//
// The byte bound is a proof: a byte-level BPE token covers at least one byte, so a body is never more tokens than bytes.
// It is also four times what an English prompt bills, and on a capped run that is the difference between going on and
// parking (a $0.50 lead list whose request 7 holds $0.35 at its least on its bytes, $0.12 on its count). A Responses or
// Messages body to a model whose tokenizer is o200k_base (`o200kModel`) is counted locally, with o200k_base and a stated
// margin (`LOCAL_COUNT_MARGIN`, `responsesLocalInputTokens`, `messagesLocalInputTokens`), on every route: straight to
// OpenAI, through a gateway, or through serve's Messages translation. A body this cannot count with a margin it can state
// (a model on another tokenizer, a file input) has no local count, and keeps its byte bound; Anthropic counts its own
// models' (the claude-agent policy's countInput). A Messages request that carries an earlier one its provider billed
// (a session's next step) is bounded by that bill and the bytes it adds (`messagesInputAfter`), on any model and route.
import { createHash } from "node:crypto";
import { o200kModel, o200kTokens } from "./o200k.js";

/** One image a request carries: the bytes its data takes in the body (its base64, or its data URL; 0 for an image the
 *  provider fetches by URL), which are counted at the image's billed size instead, and its pixel size when its data's own
 *  header says it (PNG, JPEG, GIF, WebP). */
export interface ImageInput {
  readonly bytes: number;
  readonly width?: number;
  readonly height?: number;
  /** The detail it asks for, where the API takes one (OpenAI's `low`, `high` or `auto`). */
  readonly detail?: string;
}

/** What of a request decides what its provider adds: whether it offers tools, how it asks for them, and its images. */
export interface InputShape {
  /** The request offers at least one tool. */
  tools: boolean;
  /** Its tool_choice, as Anthropic names them; absent for the provider's default. */
  toolChoice?: "auto" | "none" | "any" | "tool";
  /** Its image inputs, at any depth (earlier turns' and a tool's result included). */
  images: readonly ImageInput[];
  /** The model it is routed to, as the session names it (`anthropic/claude-sonnet-5.5` through a gateway): its provider's
   *  rule bills its images (`imageTokens`). Absent or unknown: the most any known rule bills each one as. */
  model?: string;
}

/**
 * The tool-use system prompt the Messages API adds to a request with tools, in tokens, by tool_choice. Documented per
 * model under "Pricing" in https://platform.claude.com/docs/en/agents-and-tools/tool-use/overview, and taken at the largest
 * figure listed for any current model (Claude Opus 4.7's): 675 for auto or none, 804 for any or tool. None without tools.
 */
export const ANTHROPIC_TOOL_USE_SYSTEM_PROMPT_TOKENS = Object.freeze({ autoOrNone: 675, anyOrTool: 804 });

/**
 * The most tokens one image is billed as on the Messages API, whatever its bytes: Claude bills 28x28-pixel patches of the
 * image as it resized it. The largest "Max visual tokens" documented for any model in "Resolution and token cost",
 * https://platform.claude.com/docs/en/build-with-claude/vision: 4,784 on the high-resolution tier (Claude 4.7 and later),
 * against 1,568 on the standard tier.
 */
export const ANTHROPIC_IMAGE_TOKENS_MAX = 4_784;

/**
 * The most input tokens one image can be billed as on the Responses API, whatever its bytes. An image is covered by 32 px
 * patches, one over 30,000 patches is rejected, and its patches are multiplied by the model's multiplier, at most 2.46
 * among the models listed ("Calculating costs", https://developers.openai.com/api/docs/guides/images-vision). The guide
 * states no per-image maximum, so this is that ceiling: 30,000 x 2.46. The tile-based models cost less per image. The
 * Responses API documents no prompt of its own that it adds for tools.
 */
export const OPENAI_IMAGE_TOKENS_MAX = 73_800;

/**
 * Chat Completions ("openai-completions") is spoken by OpenAI and by OpenAI-compatible gateways, which route to other
 * providers' models (Anthropic's among them). Its figure is the largest of any provider it may reach:
 *  - messages: nothing. It adds formatting tokens around each message, 3 a message, 1 for a name and 3 that prime the
 *    reply (num_tokens_from_messages in https://developers.openai.com/cookbook/examples/how_to_count_tokens_with_tiktoken),
 *    and each message's own JSON in the body ({"role":...,"content":...}, some 30 bytes of keys) is more bytes than that,
 *    so the byte bound covers them;
 *  - tools: never nothing. A gateway that routes to an Anthropic model is billed Anthropic's tool-use system prompt
 *    whatever API it speaks, and OpenAI renders tools into a prompt of its own with a fixed header; the largest documented
 *    of these is Anthropic's, 804 tokens (`ANTHROPIC_TOOL_USE_SYSTEM_PROMPT_TOKENS.anyOrTool`), taken whatever the
 *    tool_choice, since a gateway may not pass it through as Anthropic reads it;
 *  - images: OpenAI's per-image maximum, which is above Anthropic's, so a gateway routing to either is covered.
 */
const CHAT_COMPLETIONS = "openai-completions";

/**
 * The tool prompt assumed for an API whose provider documents none: 2,048 tokens a request with tools. It is an
 * assumption, not a documented figure, and it is above the largest documented one (Anthropic's 804), so a provider that
 * adds a prompt of its own for tools, as Anthropic and OpenAI do, is not undercounted where its figure is unknown.
 */
export const ASSUMED_TOOL_PROMPT_TOKENS = 2_048;

/**
 * The API kinds whose figures are documented, as pi names them. Azure's and Codex's Responses are billed as OpenAI's.
 * Every other kind (pi's "mistral-conversations", "bedrock-converse-stream", "google-generative-ai", "google-vertex",
 * "pi-messages", a faux "faux:<id>", or any other) gets the general figure: nothing for its text, which the byte bound
 * covers, `ASSUMED_TOOL_PROMPT_TOKENS` when it has tools, and OpenAI's per-image maximum, the largest documented, for each
 * image.
 */
export const INPUT_OVERHEAD_APIS: readonly string[] = Object.freeze(["anthropic-messages", "openai-responses", "azure-openai-responses", "openai-codex-responses", CHAT_COMPLETIONS]);

/** The tool-use prompt Anthropic adds for a request of `shape`: none without tools. */
const anthropicToolPrompt = (shape: InputShape): number => (!shape.tools ? 0 : shape.toolChoice === "any" || shape.toolChoice === "tool" ? ANTHROPIC_TOOL_USE_SYSTEM_PROMPT_TOKENS.anyOrTool : ANTHROPIC_TOOL_USE_SYSTEM_PROMPT_TOKENS.autoOrNone);

/**
 * The most tokens Claude bills an image of `width` x `height` pixels as: its count of 28 px patches (the
 * high-resolution tier) or its area at 750 pixels a token (the standard tier), whichever is more, at most
 * `ANTHROPIC_IMAGE_TOKENS_MAX`. Claude only ever shrinks an image before it counts it ("Resolution and token cost",
 * https://platform.claude.com/docs/en/build-with-claude/vision), so the image as sent is the most it can be billed as.
 */
export function anthropicImageTokens(width: number, height: number): number {
  return Math.min(ANTHROPIC_IMAGE_TOKENS_MAX, Math.max(Math.ceil(width / 28) * Math.ceil(height / 28), Math.ceil((width * height) / 750)));
}

/** Whether `image` is a figure the bounds can read: whole bytes, and a size of whole positive pixels or none. */
function checkedImage(image: ImageInput): ImageInput {
  const pixels = (n: unknown) => n === undefined || (Number.isSafeInteger(n) && (n as number) > 0);
  if (!image || !Number.isSafeInteger(image.bytes) || image.bytes < 0 || !pixels(image.width) || !pixels(image.height) || (image.width === undefined) !== (image.height === undefined)) {
    throw new Error(`not an image's bytes and size: ${JSON.stringify(image).slice(0, 80)}`);
  }
  return image;
}

/**
 * The input tokens a provider bills for a request of `shape` beyond its body's bytes, on the API `api` (pi's names:
 * "anthropic-messages", "openai-responses", ...): its tool prompt, and each image at what it can be billed as in place of
 * the bytes its data takes in the body (so the figure is below 0 for a request whose images' data is larger than they
 * are billed as; the body's bytes and this together are its bound). A documented API gets its documented figures; any
 * other gets the general figure (`INPUT_OVERHEAD_APIS`). Never undefined: an input that cannot be measured is the
 * body's, not the API's.
 */
export function providerInputOverhead(api: string, shape: InputShape): number {
  if (!Array.isArray(shape.images)) throw new Error(`not a list of images: ${String(shape.images).slice(0, 40)}`);
  const images = shape.images.map(checkedImage);
  // Each image at what the routed model's provider bills it as (imageTokens), whatever API carries it: a gateway speaks
  // one API for every provider it routes to.
  const imagesNet = images.reduce((sum, image) => sum + imageTokens(shape.model, image) - image.bytes, 0);
  if (api === "anthropic-messages") return anthropicToolPrompt(shape) + imagesNet;
  if (api === CHAT_COMPLETIONS) return (shape.tools ? ANTHROPIC_TOOL_USE_SYSTEM_PROMPT_TOKENS.anyOrTool : 0) + imagesNet;
  if (INPUT_OVERHEAD_APIS.includes(api)) return imagesNet;
  return (shape.tools ? ASSUMED_TOOL_PROMPT_TOKENS : 0) + imagesNet;
}

/** The provider whose image rule a model id is billed by, by the id as the session names it (a gateway's
 *  `vendor/model`, or the vendor's own): undefined for one the rules do not know. */
export function imageProviderOf(model: string | undefined): "anthropic" | "openai" | "google" | undefined {
  if (!model) return undefined;
  if (/^anthropic\/|(^|\/)claude/i.test(model)) return "anthropic";
  if (/^openai\/|(^|\/)(gpt|chatgpt|codex|o\d)/i.test(model)) return "openai";
  if (/^google\/|(^|\/)gemini/i.test(model)) return "google";
  return undefined;
}

/**
 * The most tokens OpenAI bills an image of `width` x `height` as, by its "Calculating costs" rules
 * (https://developers.openai.com/api/docs/guides/images-vision):
 *  - the tile rule, for every model: at detail "low", 85 tokens; otherwise (high, or auto, which may choose high) the
 *    image fit within 2048 x 2048, then its shorter side brought to 768 (up as well as down, the dearer reading for a
 *    small image), each 512 px tile 170 tokens beside a base of 85. A gpt-4o-mini model bills 2,833 and 5,667 a tile;
 *  - the patch rule, for the models it lists as billed by 32 px patches (`openaiPatchMultiplier`): its patches at the
 *    model's multiplier, when that is more.
 * At most `OPENAI_IMAGE_TOKENS_MAX`. With no model named, every rule at its dearest: gpt-4o-mini's tiles and the patches
 * at the largest multiplier, 2.46.
 */
export function openaiImageTokens(width: number, height: number, model?: string, detail?: string): number {
  // gpt-4o-mini's tile rates are the dearest: a model not named (a gateway's alias may be one) is held to them.
  const mini = model === undefined || /4o-mini/i.test(model);
  let tiled: number;
  if (detail === "low") tiled = mini ? 2_833 : 85;
  else {
    const fit = Math.min(1, 2048 / Math.max(width, height));
    const short = 768 / Math.min(width * fit, height * fit);
    const tiles = Math.ceil((width * fit * short) / 512) * Math.ceil((height * fit * short) / 512);
    tiled = mini ? 2_833 + 5_667 * tiles : 85 + 170 * tiles;
  }
  const multiplier = openaiPatchMultiplier(model);
  const patched = multiplier > 0 ? Math.ceil(Math.ceil(width / 32) * Math.ceil(height / 32) * multiplier) : 0;
  return Math.min(OPENAI_IMAGE_TOKENS_MAX, Math.max(tiled, patched));
}

/** The multiplier OpenAI bills a patch-billed model's 32 px patches at: 2.46 for a nano model, 1.72 for o4-mini (and
 *  codex-mini, built on it), 1.62 for another mini model (gpt-4o-mini excepted: it bills tiles); 0 for a tile-billed
 *  model; 2.46, the largest, for a model not named. */
export function openaiPatchMultiplier(model: string | undefined): number {
  if (model === undefined) return 2.46;
  if (/nano/i.test(model)) return 2.46;
  if (/o4-mini|codex-mini/i.test(model)) return 1.72;
  if (/mini/i.test(model) && !/4o-mini/i.test(model)) return 1.62;
  return 0;
}

/** What Gemini bills a picture as at the most ("Media resolution" and "Image understanding" in its API docs): 258 tokens
 *  an image at most 384 px on each side, else 258 for each 768 px tile; and a picture at Gemini 3's high media resolution
 *  1,120 tokens. The more of the two. */
export const GEMINI_HIGH_RESOLUTION_TOKENS = 1_120;
export function geminiImageTokens(width: number, height: number): number {
  const tiled = width <= 384 && height <= 384 ? 258 : 258 * Math.ceil(width / 768) * Math.ceil(height / 768);
  return Math.max(tiled, GEMINI_HIGH_RESOLUTION_TOKENS);
}

/**
 * The most tokens `image` is billed as by the routed `model`'s provider: Anthropic's, OpenAI's or Google's rule by its
 * size; for a model of another provider, or of none known, the most any of the three rules bills it as. An image whose
 * size cannot be read counts at the largest per-image maximum documented, `OPENAI_IMAGE_TOKENS_MAX` (Anthropic's own,
 * `ANTHROPIC_IMAGE_TOKENS_MAX`, on a Claude model), never at its bytes.
 */
export function imageTokens(model: string | undefined, image: ImageInput): number {
  const provider = imageProviderOf(model);
  if (image.width === undefined || image.height === undefined) return provider === "anthropic" ? ANTHROPIC_IMAGE_TOKENS_MAX : OPENAI_IMAGE_TOKENS_MAX;
  const { width, height } = image;
  if (provider === "anthropic") return anthropicImageTokens(width, height);
  if (provider === "openai") return openaiImageTokens(width, height, model, image.detail);
  if (provider === "google") return geminiImageTokens(width, height);
  // Of no provider known: every OpenAI rule (no model named), beside Anthropic's and Google's.
  return Math.max(anthropicImageTokens(width, height), openaiImageTokens(width, height), geminiImageTokens(width, height));
}

/** The pixel size an image's base64 `data` says in its own header (PNG, JPEG, GIF or WebP), or undefined: another format,
 *  or a header that cannot be read. Only its start is decoded (a JPEG's frame header within its first 256 KiB). */
export function imageSizeOf(data: string): { width: number; height: number } | undefined {
  const head = Buffer.from(data.slice(0, 349_528), "base64");
  const sized = (width: number, height: number) => (width > 0 && height > 0 ? { width, height } : undefined);
  if (head.length >= 24 && head.readUInt32BE(0) === 0x89504e47 && head.toString("latin1", 12, 16) === "IHDR") return sized(head.readUInt32BE(16), head.readUInt32BE(20));
  if (head.length >= 10 && head.toString("latin1", 0, 4) === "GIF8") return sized(head.readUInt16LE(6), head.readUInt16LE(8));
  if (head.length >= 30 && head.toString("latin1", 0, 4) === "RIFF" && head.toString("latin1", 8, 12) === "WEBP") {
    const kind = head.toString("latin1", 12, 16);
    if (kind === "VP8X") return sized(1 + head.readUIntLE(24, 3), 1 + head.readUIntLE(27, 3));
    if (kind === "VP8L") { const bits = head.readUInt32LE(21); return sized(1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff)); }
    if (kind === "VP8 ") return sized(head.readUInt16LE(26) & 0x3fff, head.readUInt16LE(28) & 0x3fff);
    return undefined;
  }
  if (head.length >= 4 && head[0] === 0xff && head[1] === 0xd8) {
    // Walk the segments to a start-of-frame marker (SOF0-SOF15, but not DHT, JPG or DAC), which holds the height then width.
    for (let at = 2; at + 9 <= head.length; ) {
      if (head[at] !== 0xff) return undefined;
      const marker = head[at + 1]!;
      if (marker === 0xff) { at += 1; continue; }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { at += 2; continue; }
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return sized(head.readUInt16BE(at + 7), head.readUInt16BE(at + 5));
      at += 2 + head.readUInt16BE(at + 2);
    }
  }
  return undefined;
}

const plain = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** A Messages body's content blocks where the API reads them, in order: each message's, and each block inside a
 *  tool_result among them. */
function messagesBlocks(messages: unknown): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const message of list(messages)) {
    if (!plain(message)) continue;
    for (const block of list(message.content)) {
      if (!plain(block)) continue;
      out.push(block);
      if (block.type === "tool_result") for (const inner of list(block.content)) if (plain(inner)) out.push(inner);
    }
  }
  return out;
}

/** A Messages body's images, only where the API reads one as an image: a block of a message's content, or of a
 *  tool_result's content, in every turn. Each is a base64 source's data, or a URL's (no bytes). An image-shaped object
 *  anywhere else (a tool call's arguments) is text to the provider: its bytes stay counted as they are. */
export function messagesImagesIn(messages: unknown): ImageInput[] {
  return messagesBlocks(messages).filter((block) => block.type === "image").map((block) => (plain(block.source) && block.source.type === "base64" ? imageInputOf(block.source.data) : { bytes: 0 }));
}

/** The parts of a Responses body the API reads as images, in order: an `input_image` item, a part of an item's content,
 *  a part of a function call's or a custom tool call's output. */
function responsesImageParts(input: unknown): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const image = (part: unknown) => { if (plain(part) && part.type === "input_image") out.push(part); };
  for (const item of list(input)) {
    if (!plain(item)) continue;
    image(item);
    for (const part of list(item.content)) image(part);
    if (item.type === "function_call_output" || item.type === "custom_tool_call_output") for (const part of list(item.output)) image(part);
  }
  return out;
}

/** A Responses body's images, only where the API reads one as an image (`responsesImageParts`), in every turn. Each is a
 *  data URL's, or a URL's or file id's (no bytes). An image-shaped object anywhere else is text to the provider: its
 *  bytes stay counted as they are. */
export function responsesImagesIn(input: unknown): ImageInput[] {
  return responsesImageParts(input).map((part) => ({ ...imageInputOf(part.image_url), ...(typeof part.detail === "string" ? { detail: part.detail } : {}) }));
}

/** The items of `type` in `value`, at any depth (a tool's output holds them). */
function itemsIn(value: unknown, type: string): number {
  if (Array.isArray(value)) return value.reduce((n: number, item) => n + itemsIn(item, type), 0);
  if (!plain(value)) return 0;
  return (value.type === type ? 1 : 0) + Object.values(value).reduce((n: number, item) => n + itemsIn(item, type), 0);
}

/**
 * The bytes JSON's escapes add to the text a Responses body carries for the model to read as it is, beyond that text's
 * own UTF-8 bytes: in `instructions`, and in each `input` item, a message's text, a function call's arguments, a custom
 * tool call's input, a tool's output (a string, or its text parts) and a reasoning summary's text.
 *
 * Why the input bound may count that text at its own bytes: the model reads it as the string itself, never as its JSON
 * spelling in the body. OpenAI's counting recipe encodes each message's decoded value and adds a fixed few tokens a
 * message (num_tokens_from_messages,
 * https://github.com/openai/openai-cookbook/blob/db3144982aa26b87a9bdfb692b4fbedfdf8a14d5/examples/How_to_count_tokens_with_tiktoken.ipynb),
 * and the harmony format OpenAI published for its models puts a message's content, a call's arguments and a tool's
 * output between its special tokens as raw text (`<|message|>{"location":"San Francisco"}<|call|>`,
 * https://github.com/openai/harmony/blob/e0ce87d1c3b9f59dec2e27de4770c769f03ebbd3/docs/format.md#receiving-tool-calls).
 * A byte-level BPE token covers at least one byte of the text it encodes, so that text is at most its UTF-8 bytes in
 * tokens; the escape characters JSON adds around it (`\"`, `\\`, `\n`, `\t`, `\u0000`) are bytes the body spends that no
 * token of it is billed for. Every other byte is counted as sent, as before: the keys, ids and structure of each item
 * still cover the framing the provider puts around it (a role, a recipient, a few special tokens: fewer than the bytes
 * of the keys the item spends); the tool definitions (`tools`, and code mode's `additional_tools` item) are counted
 * whole, since a template renders them into a prompt of its own that may quote their strings again (harmony's
 * TypeScript namespace); and encrypted reasoning is base64, which JSON never escapes, so it keeps its own bytes.
 */
export function responsesEscapedBytes(body: Record<string, unknown>): number {
  // What the proxy sends is JSON.stringify's spelling, so the escapes are measured by the same spelling.
  const escaped = (text: unknown) => (typeof text === "string" ? Buffer.byteLength(JSON.stringify(text), "utf8") - 2 - Buffer.byteLength(text, "utf8") : 0);
  const textOf = (content: unknown) => (typeof content === "string" ? escaped(content) : list(content).reduce((n: number, part) => n + (plain(part) && (part.type === "input_text" || part.type === "output_text" || part.type === "summary_text" || part.type === "reasoning_text") ? escaped(part.text) : 0), 0));
  let sum = escaped(body.instructions);
  for (const item of list(body.input)) {
    if (!plain(item)) continue;
    if (item.type === "message" || (item.type === undefined && typeof item.role === "string")) sum += textOf(item.content);
    else if (item.type === "function_call") sum += escaped(item.arguments);
    else if (item.type === "custom_tool_call") sum += escaped(item.input);
    else if (item.type === "function_call_output" || item.type === "custom_tool_call_output") sum += textOf(item.output);
    else if (item.type === "reasoning") sum += textOf(item.summary) + textOf(item.content);
  }
  return sum;
}

/**
 * The input tokens the provider bills for a Responses `body` beyond its bytes (`providerInputOverhead`, with its
 * sources), less the escapes in the text it carries (`responsesEscapedBytes`, with the argument for it). The Responses
 * API documents no prompt of its own that it adds on these routes, and the framing it puts around each input item and
 * tool definition is a few tokens each, fewer than the bytes of the JSON keys that item already spends in the body. An
 * image is billed by its area, not its bytes: each counts at the most it can be billed as, in place of the bytes its
 * data URL takes in the body. A file input (a PDF, billed by its pages) has no stated bound, so a body with one cannot
 * be measured: this throws, and the request's input is unknown. Codex's and OpenCode's policies both use it.
 */
export function responsesInputOverhead(body: Record<string, unknown>): number {
  if (itemsIn(body.input, "input_file") > 0) throw new Error("a file input's billed size has no stated bound");
  return providerInputOverhead("openai-responses", { tools: Array.isArray(body.tools) && body.tools.length > 0, images: responsesImagesIn(body.input), ...(typeof body.model === "string" ? { model: body.model } : {}) }) - responsesEscapedBytes(body);
}

/**
 * The margin a local count adds, and why each part:
 *  - `share`, 10% of the counted tokens: the count is o200k_base's, the vocabulary tiktoken names for gpt-4o, gpt-4.1,
 *    gpt-4.5, gpt-5, the o-series and gpt-oss (MODEL_PREFIX_TO_ENCODING,
 *    https://github.com/openai/tiktoken/blob/79dc2c0533685b893616c78160b5d9e40876e724/tiktoken/model.py#L7-L37). A later
 *    model that bills by a revised vocabulary may split some text finer; a tenth more covers a revision of that order.
 *  - `perItem`, 16 tokens for each input item (and each part of a tool's result), each tool and the instructions: the framing the provider renders around
 *    each (harmony's `<|start|>assistant<|channel|>commentary to=functions.read <|constrain|>json<|message|>`, some 12
 *    tokens, https://github.com/openai/harmony/blob/e0ce87d1c3b9f59dec2e27de4770c769f03ebbd3/docs/format.md), beside
 *    the cookbook's 3 a message (num_tokens_from_messages,
 *    https://github.com/openai/openai-cookbook/blob/db3144982aa26b87a9bdfb692b4fbedfdf8a14d5/examples/How_to_count_tokens_with_tiktoken.ipynb).
 *  - `perRequest`, 256 tokens: the system message the provider writes itself (harmony's identity, dates, reasoning level
 *    and channels, some 60 tokens), the tools' namespace header and the reply's priming.
 * The count is of the body as sent, its JSON keys, ids, quotes and escapes included, which the provider bills none of as
 * text: that slack is on top of the margin. What the tokenizer cannot see is counted apart: each image at the most its
 * provider bills it as (`imageTokens`), never at its base64, and an item's `encrypted_content` at its bytes (its plaintext
 * is billed, and a byte bounds a token), but for a reasoning item whose answer is known (`sealedMemory`).
 */
export const LOCAL_COUNT_MARGIN = Object.freeze({ share: 0.1, perItem: 16, perRequest: 256 });

/** `tokens` counted over a body of `items` items, with `opaque` tokens counted apart, as `LOCAL_COUNT_MARGIN` adds them. */
const withMargin = (tokens: number, items: number, opaque: number): number => Math.ceil(tokens * (1 + LOCAL_COUNT_MARGIN.share)) + LOCAL_COUNT_MARGIN.perItem * items + LOCAL_COUNT_MARGIN.perRequest + opaque;

/** Of the reasoning `items` carry, the bytes of sealed pieces a local count and a recorded bound do not count, because the
 *  answer that made them is known (`sealedMemory`): for each answer, its pieces' bytes past its output tokens. A piece
 *  carried twice is billed twice: the second stays at its bytes. */
function sealedSaving(items: readonly unknown[], sealedOf: (content: string) => SealedAnswer | undefined): number {
  const carried = new Set<string>();
  const answers = new Map<SealedAnswer, number>();
  for (const item of items) {
    if (!plain(item) || item.type !== "reasoning" || typeof item.encrypted_content !== "string" || carried.has(item.encrypted_content)) continue;
    const answer = sealedOf(item.encrypted_content);
    if (answer === undefined) continue;
    carried.add(item.encrypted_content);
    answers.set(answer, (answers.get(answer) ?? 0) + Buffer.byteLength(item.encrypted_content, "utf8"));
  }
  return [...answers].reduce((sum, [answer, bytes]) => sum + Math.max(0, bytes - answer.outputTokens), 0);
}

/** The output tokens the provider billed for one answer: one object for all the sealed reasoning that answer made. */
export interface SealedAnswer { readonly outputTokens: number }

/** What one local count says of the reasoning items with `encrypted_content` its body carried: how many there were
 *  (`sealed`), how many of them it counted at their answer's output (`matched`), and how many tokens lower than at their
 *  bytes the count is for it (`matchedLess`). */
export interface SealedTally { sealed?: number; matched?: number; matchedLess?: number }

/** The most sealed items remembered: past it the oldest is let go, and counts at its bytes again. Also the most a new
 *  process reads from the run's records (`recordedSealed`). */
export const SEALED_KEPT = 4_096;

/** The most hashes one answer's record keeps: a piece past them counts at its bytes in a later process. */
export const SEALED_PER_ANSWER = 128;

/** What an answer's record keeps of the sealed reasoning it made: each item's hash (`sealedMemory().hash`, never its
 *  content) and the answer's output tokens. It stays on the run's own record, beside its answer. */
export interface RecordedSealed { readonly hashes: readonly string[]; readonly outputTokens: number }

/** A SHA-256 in base64, the shape of `sealedMemory().hash`. */
const SEALED_HASH = /^[A-Za-z0-9+/]{43}=$/;

/** The hashes a record's `value` holds, those that can be read, at most SEALED_PER_ANSWER. */
export function sealedHashesOf(value: unknown): string[] {
  return Array.isArray(value) ? value.slice(0, SEALED_PER_ANSWER).filter((each): each is string => typeof each === "string" && SEALED_HASH.test(each)) : [];
}

/**
 * What a proxy remembers of the sealed reasoning its answers made: for each item, by a hash of its `encrypted_content`
 * (never the text), the answer that made it. A later request that carries the item back unchanged counts it at that
 * answer's output tokens, never past its bytes, and the items of one answer together at that figure once.
 *
 * Why that is not under the bill: an answer's reasoning tokens are part of the output tokens it is billed for
 * (https://developers.openai.com/api/docs/guides/reasoning), and a reasoning item seals that reasoning. That what is
 * billed for carrying it back is no more than those tokens is taken from this: OpenAI's documentation states no figure
 * for it. Only a `reasoning` item is counted so: a compaction item carries earlier state too, which no one answer's
 * output covers. An item not remembered (its answer reported no usage, its content changed, no record of it says who
 * made it) counts at its bytes. A new process remembers what its run's records say of earlier answers (RecordedSealed).
 */
export function sealedMemory() {
  const items = new Map<string, SealedAnswer>();
  const hash = (content: string) => createHash("sha256").update(content).digest("base64");
  return {
    hash,
    keep(hashes: readonly string[], outputTokens: number): void {
      if (!Number.isSafeInteger(outputTokens) || outputTokens <= 0) return;
      const answer: SealedAnswer = { outputTokens };
      for (const each of hashes) items.set(each, answer);
      while (items.size > SEALED_KEPT) items.delete(items.keys().next().value as string);
    },
    of: (content: string): SealedAnswer | undefined => items.get(hash(content)),
  };
}

/** The `encrypted_content` of the reasoning item one event of a Responses stream ends, by the event's data: the item as
 *  a client carries it back (`response.output_item.done`). Undefined for any other event. */
export function responsesSealedIn(data: string): string | undefined {
  if (!data.includes("encrypted_content") || !data.includes("response.output_item.done")) return undefined;
  try {
    const event = JSON.parse(data) as unknown;
    if (!plain(event) || event.type !== "response.output_item.done" || !plain(event.item) || event.item.type !== "reasoning") return undefined;
    return typeof event.item.encrypted_content === "string" ? event.item.encrypted_content : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The local count of a Responses `body`'s input tokens, margin included (`LOCAL_COUNT_MARGIN`): its JSON as sent, counted
 * with o200k_base, with each `encrypted_content` at its bytes (a reasoning item's at its answer's output where `sealedOf`
 * knows it: `sealedMemory`) and each image at what it is billed as in place of their text. Undefined (the body keeps its byte bound) for a model whose tokenizer is not o200k_base (`o200kModel`), for a body
 * with a file input (billed by its pages, with no stated bound), and for a body that is not an object. A `tally` given
 * is filled with the numbers of its sealed reasoning items.
 */
export async function responsesLocalInputTokens(body: Record<string, unknown>, sealedOf?: (content: string) => SealedAnswer | undefined, tally: SealedTally = {}): Promise<number | undefined> {
  if (!plain(body) || !o200kModel(body.model)) return undefined;
  const model = body.model as string;
  if (itemsIn(body.input, "input_file") > 0) return undefined;
  const images = new Set<object>(responsesImageParts(body.input));
  // Every image the API reads counts once, at the most it is billed as, whatever names it: a data URL by its size, and an
  // http URL, a file id or no reference at all at the most an image of unknown size is billed (`imageTokens`), as the
  // byte bound counts it (`responsesImagesIn`). Never as the few tokens of its JSON.
  let opaque = 0;
  for (const part of images) {
    const { image_url: url, detail } = part as { image_url?: unknown; detail?: unknown };
    opaque += imageTokens(model, { ...imageInputOf(url), ...(typeof detail === "string" ? { detail } : {}) });
  }
  // The known items carried, and the bytes of each answer's among them. An item carried twice is billed twice: the second
  // counts at its bytes.
  const carried = new Set<string>();
  const answers = new Map<SealedAnswer, number>();
  let sealed = 0;
  // The body as sent, with what the tokenizer cannot count left out of the text and counted on its own.
  const text = JSON.stringify(body, function (this: unknown, key: string, value: unknown) {
    if (key === "encrypted_content" && typeof value === "string") {
      const reasoning = (this as { type?: unknown }).type === "reasoning";
      if (reasoning) sealed += 1;
      const answer = reasoning && !carried.has(value) ? sealedOf?.(value) : undefined;
      if (answer === undefined) opaque += Buffer.byteLength(value, "utf8");
      else {
        carried.add(value);
        answers.set(answer, (answers.get(answer) ?? 0) + Buffer.byteLength(value, "utf8"));
      }
      return "";
    }
    if (key === "image_url" && typeof value === "string" && typeof this === "object" && this !== null && images.has(this)) return "";
    return value;
  });
  // Each input item, and each part of a function call's output (the provider frames each part it renders, as it does a
  // Messages tool_result's blocks), each tool and the instructions.
  const outputParts = list(body.input).reduce<number>((sum, item) => sum + (plain(item) && item.type === "function_call_output" ? list(item.output).filter(plain).length : 0), 0);
  const items = list(body.input).length + outputParts + list(body.tools).length + (typeof body.instructions === "string" && body.instructions !== "" ? 1 : 0);
  let less = 0;
  for (const [answer, bytes] of answers) {
    opaque += Math.min(answer.outputTokens, bytes);
    less += Math.max(0, bytes - answer.outputTokens);
  }
  tally.sealed = sealed;
  tally.matched = carried.size;
  tally.matchedLess = less;
  return withMargin(await o200kTokens(text), items, opaque);
}

/**
 * The local count of a Messages `body`'s input tokens, margin included (`LOCAL_COUNT_MARGIN`), by the same rule as a
 * Responses body's (`responsesLocalInputTokens`), for a Messages request to a model whose tokenizer is o200k_base: one
 * serve's translation sends on to a provider of another API (pi's session on `openai/gpt-6.1-sol` through OpenRouter,
 * whose chat completions carry the same text). Its JSON as sent, counted with o200k_base, with a thinking block's
 * `signature` and a redacted one's `data` at their bytes and each image at what it is billed as on the routed model, in
 * place of their text. An item is each message's block and each block inside a tool_result (one for a message with
 * none), each tool and each system block: the provider frames each turn, call, result and part of a result it renders.
 * Undefined (the body keeps its byte bound) for a model whose tokenizer is not o200k_base (every Claude model: Anthropic
 * counts those itself, or the byte bound holds), for a body with a document (billed by its pages, with no stated bound),
 * and for a body that is not an object.
 */
export async function messagesLocalInputTokens(body: Record<string, unknown>): Promise<number | undefined> {
  if (!plain(body) || !o200kModel(body.model)) return undefined;
  const model = body.model as string;
  const blocks = messagesBlocks(body.messages);
  if (blocks.some((block) => block.type === "document")) return undefined;
  // Every image the API reads counts once, at the most it is billed as (`imageTokens`): a base64 source by the size its
  // header says, a URL's at the most an image of unknown size is billed, as the byte bound counts it (`messagesImagesIn`).
  let opaque = messagesImagesIn(body.messages).reduce((sum, image) => sum + imageTokens(model, image), 0);
  const sources = new Set(blocks.filter((block) => block.type === "image" && plain(block.source)).map((block) => block.source as object));
  // The body as sent, with what the tokenizer cannot count left out of the text and counted on its own.
  const text = JSON.stringify(body, function (this: unknown, key: string, value: unknown) {
    const holder = this as { type?: unknown } | null;
    if (typeof value === "string" && ((key === "signature" && holder?.type === "thinking") || (key === "data" && holder?.type === "redacted_thinking"))) {
      opaque += Buffer.byteLength(value, "utf8");
      return "";
    }
    if (key === "data" && typeof value === "string" && typeof this === "object" && this !== null && sources.has(this)) return "";
    return value;
  });
  const messages = list(body.messages).filter(plain);
  const system = typeof body.system === "string" ? (body.system === "" ? 0 : 1) : list(body.system).length;
  const items = messages.reduce((sum, message) => sum + Math.max(1, messagesBlocks([message]).length), 0) + list(body.tools).length + system;
  return withMargin(await o200kTokens(text), items, opaque);
}

/** An earlier request of a session and the input tokens its provider billed for it (input, cache reads and cache writes
 *  together), as its answer reported them. `cacheRead` and `cacheWrite`: the parts of them its answer reported read from
 *  and written to its provider's cache; `at`: when its answer was read, in ms since the epoch (the proxy's clock). Each
 *  absent where it was not kept: a later request reads no cache from it (`messagesCachedAfter`, `responsesCachedAfter`,
 *  `responsesReportedCachedAfter`). */
export interface BilledRequest {
  readonly body: Record<string, unknown>;
  readonly inputTokens: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
  readonly at?: number;
  /** The body as its client sent it, where the host placed a note in it (the cap's wrap-up): what a later request of the
   *  client's carries, never the note. Absent: `body` is the client's own. */
  readonly clientBody?: Record<string, unknown>;
}

/** How long after an earlier request's answer a later one is expected to read what it left in its provider's cache: 4
 *  minutes, inside the 5 that Anthropic keeps a cache entry unread by default and the 5 to 10 that OpenAI keeps one
 *  (Anthropic's prompt caching guide; OpenAI's prompt caching guide). The same window the cap's earlier "expected" mode
 *  read. Past it, a request is priced as if its provider cached none of it. */
export const CACHE_WARM_MS = 4 * 60_000;

/** The shortest prefix OpenAI caches, and the steps a cached prefix grows by past it (OpenAI's prompt caching guide). */
const OPENAI_CACHE_LEAST_TOKENS = 1_024;
const OPENAI_CACHE_STEP_TOKENS = 128;

/** The fields of a Messages body that bill no input: how much it may answer, whether it streams, and who asks. */
const UNBILLED_FIELDS: ReadonlySet<string> = new Set(["messages", "max_tokens", "stream", "metadata"]);

/** A tool or a content block without its own cache marker, its `cache_control` key: a marker bills no token. Only that
 *  key: one deeper (a schema's property, a tool call's input) is text the model reads. */
const unmarked = (block: unknown): unknown => {
  if (!plain(block)) return block;
  const { cache_control: _marker, ...rest } = block;
  return rest;
};
/** Content blocks without the cache markers the API reads in them: on each block, and on each block of a tool result's
 *  content. */
const unmarkedBlocks = (blocks: unknown): unknown =>
  Array.isArray(blocks)
    ? blocks.map((block) => {
        const bare = unmarked(block);
        return plain(bare) && bare.type === "tool_result" && Array.isArray(bare.content) ? { ...bare, content: bare.content.map(unmarked) } : bare;
      })
    : blocks;
/** A content (a message's, or the system prompt) as the API reads it: a string is one text block. */
const asBlocks = (content: unknown): unknown => (typeof content === "string" ? [{ type: "text", text: content }] : content);
/**
 * A body's field (`name`), or one of its messages (`message`), as the model reads it: without the cache markers, where
 * the Messages API reads one (Anthropic's prompt caching guide, "What can be cached": a tool definition, a block of the
 * system prompt, a block of a message's content, and so a tool use or tool result, and the API's `ToolResultBlockParam`,
 * whose content blocks each take one). A `cache_control` anywhere else is not a marker and bills as text.
 */
const readOf = (name: string | undefined, value: unknown): string => {
  if (name === undefined) return JSON.stringify(plain(value) ? { ...value, content: unmarkedBlocks(asBlocks(value.content)) } : value);
  if (name === "system") return JSON.stringify(unmarkedBlocks(asBlocks(value)));
  if (name === "tools") return JSON.stringify(Array.isArray(value) ? value.map(unmarked) : value);
  return JSON.stringify(value);
};

/** What a request's record keeps of its body, so a later process can tell a request that carries it whole: how many items
 *  its input held (`items`), a hash of them and of every field that bills input (`hash`), and the same hash without the
 *  system prompt (`withoutPrompt`: `system`, or a Responses body's `instructions`), for a later request whose prompt
 *  changed. Admission records whether a host note went with it (`noted`), outside the hashes. Older records lack
 *  `withoutPrompt` and `noted`. */
export type InputMark = { readonly items: number; readonly hash: string; readonly withoutPrompt?: string; readonly noted?: boolean };

/** An answered request as the session's records say it: its mark, the input its provider billed for it, how much of that
 *  input it read from and wrote to its cache (`cached`), and when it was booked (`at`, in ms since the epoch). */
export interface RecordedRequest { readonly mark: InputMark; readonly inputTokens: number; readonly cached?: number; readonly at?: number }

/** A recorded answer's bound on a request that carries its input whole under another system prompt: at most `atMost`
 *  input tokens, none of them to be taken as cached (the prompt is at the very start of what a provider caches). */
export interface PromptChangedBound { readonly atMost: number; readonly promptChanged: true }

/** The mark of a body's `fields` that bill input (name and value as the model reads them; one with no value is none), the
 *  field `prompt` among them, and the first `count` of its `items`, each a JSON text: JSON holds no line break of its own,
 *  so a line is one part. */
function markOf(prompt: string, fields: readonly (readonly [string, string | undefined])[], items: readonly unknown[], count: number, read: (item: unknown) => string): InputMark | undefined {
  if (!(Number.isSafeInteger(count) && count > 0) || items.length < count) return undefined;
  const whole = createHash("sha256");
  const rest = createHash("sha256");
  const add = (line: string, inRest = true) => { whole.update(line); if (inRest) rest.update(line); };
  for (const [name, value] of [...fields].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) if (value !== undefined) add(`${JSON.stringify(name)}:${value}\n`, name !== prompt);
  add("\n");
  for (let i = 0; i < count; i++) add(`${read(items[i])}\n`);
  return { items: count, hash: whole.digest("base64"), withoutPrompt: rest.digest("base64") };
}

/** The mark of a Messages `body` up to its first `count` messages (all of them by default), read as `messagesInputAfter`
 *  compares two bodies. */
export function messagesInputMark(body: Record<string, unknown>, count = list(body.messages).length): InputMark | undefined {
  const fields = Object.keys(body).filter((name) => !UNBILLED_FIELDS.has(name)).map((name) => [name, readOf(name, body[name])] as const);
  return markOf("system", fields, list(body.messages), count, (message) => readOf(undefined, message));
}

/** A note may have excluded reasoning from the earlier bill. Only an explicit false rules it out on a record.
 *  Count whole blocks from the matched prefix of the new request, including signatures and encrypted data. */
function sharedReasoningBytes(api: "messages" | "responses", items: unknown[], shared: number, noted: boolean | undefined): number {
  if (noted === false) return 0;
  const prefix = items.slice(0, shared);
  const blocks = api === "messages" ? messagesBlocks(prefix) : prefix.filter(plain);
  let bytes = 0;
  for (const block of blocks) {
    if (api === "messages" ? block.type === "thinking" || block.type === "redacted_thinking" : block.type === "reasoning") {
      bytes += Buffer.byteLength(JSON.stringify(block));
    }
  }
  return bytes;
}

/** Why a recorded mark gave a request no bound, in one word: the record holds no billed count (`bill`), the request has
 *  fewer items than the mark (`shorter`), an item or a field other than the system prompt differs (`changed`), or what it
 *  adds holds a file or a document (`file`). */
export type MarkUnused = "bill" | "shorter" | "changed" | "file";

/** What a bound from a recorded answer may read beside the record: the sealed reasoning this process knows
 *  (`sealedMemory`), and where it says why the mark gave no bound. */
export interface MarkContext { readonly sealedOf?: (content: string) => SealedAnswer | undefined; unused?: MarkUnused }

/** The bound an earlier request's record gives on one that carries its first `mark.items` items: `inputTokens`, what the
 *  items it adds can be billed (`added`), and its shared thinking. Under the same fields, a number. Under another system
 *  prompt (`prompt`) and the same fields otherwise, all of the new prompt's bytes as well: the old one is in the bill, so
 *  the figure is never too few. The shared thinking is then counted at full bytes, as after a note.
 *
 *  There, and after a note, a Responses reasoning item whose answer is known counts at that answer's output in place of
 *  its sealed bytes (`sealedSaving`), the rest of the item at its bytes. The figure stays an upper bound by the local
 *  count's own premise: what bills for carrying an answer's sealed pieces back is no more than its output tokens. The
 *  earlier bill covers what was billed of the shared items then, and what may come back beside it is at most that. */
function afterMark(
  api: "messages" | "responses", { mark, inputTokens }: RecordedRequest, now: InputMark | undefined, prompt: unknown, items: unknown[],
  added: (added: readonly unknown[]) => number | undefined, context: MarkContext,
): number | PromptChangedBound | undefined {
  const unused = (why: MarkUnused): undefined => { context.unused = why; return undefined; };
  if (!tokens(inputTokens)) return unused("bill");
  if (!now) return unused("shorter");
  const same = now.hash === mark.hash;
  if (!same && (mark.withoutPrompt === undefined || now.withoutPrompt !== mark.withoutPrompt)) return unused("changed");
  const more = added(items.slice(mark.items));
  if (more === undefined) return unused("file");
  const saved = api === "responses" && context.sealedOf && (!same || mark.noted !== false) ? sealedSaving(items, context.sealedOf) : 0;
  const bound = inputTokens + sharedReasoningBytes(api, items, mark.items, same ? mark.noted : true) + more - saved;
  if (same) return bound;
  return { atMost: bound + (prompt === undefined ? 0 : Buffer.byteLength(JSON.stringify(prompt), "utf8")), promptChanged: true };
}

/** `messagesInputAfter` for a request an earlier process sent, known by its record: undefined unless `body` carries every
 *  message of it, unchanged and first, under the same fields, its system prompt aside (afterMark). */
export function messagesInputAfterMark(recorded: RecordedRequest, body: Record<string, unknown>, context: MarkContext = {}): number | PromptChangedBound | undefined {
  return afterMark("messages", recorded, messagesInputMark(body, recorded.mark.items), body.system, list(body.messages), (added) => messagesAdded(added, body.model), context);
}

/** The most input the messages `added` can be billed for: their bytes, each image at the most it is billed as in place of
 *  its data's. Undefined when they hold a document. */
function messagesAdded(added: readonly unknown[], model: unknown): number | undefined {
  if (messagesBlocks(added).some((block) => block.type === "document")) return undefined;
  const images = messagesImagesIn(added).reduce((sum, image) => sum + imageTokens(typeof model === "string" ? model : undefined, image) - image.bytes, 0);
  return Buffer.byteLength(JSON.stringify(added), "utf8") + images;
}

/**
 * The most input tokens a Messages `body` can be billed for, from an earlier request of its session that the provider
 * billed (`earlier`): that request's billed input, plus the bytes of the messages `body` carries after the ones the two
 * share, each image among them at the most it is billed as in place of its data's bytes. Undefined (no figure: the body
 * keeps its other bounds) when the two differ in anything but their messages and the fields that bill no input
 * (`max_tokens`, `stream`, `metadata`), when the earlier request's figure is not a count, or when the messages it adds
 * hold a document (billed by its pages, with no stated bound).
 *
 * The earlier bill covers the system prompt, tools and shared messages except for thinking the provider left out.
 * A host note can change the last user message or sit before trailing system messages. Use the longer shared prefix
 * of the sent and client bodies. On models that keep only the current turn's thinking, user text in the note can end
 * the tool loop. The next request with only tool results can bring that thinking back. After any note, count all
 * shared thinking blocks at their full bytes, even when both prefixes match equally far. With that allowance, omitting
 * the note from the comparison can only overcount: the bill still includes the note.
 *
 * Added messages use the byte bound (`inputTokensMaxOf`): a byte-level BPE token covers at least one byte and the
 * JSON keys cover role markers. Compare messages as the model reads them: cache markers (`readOf`) bill nothing,
 * and string content reads as a single text block.
 *
 * It needs no tokenizer, so it bounds a Claude model through a gateway (OpenRouter), which counts nothing and whose
 * tokenizer is not o200k_base: the CLI's second request, read at its bytes, is four times what it bills.
 */
export function messagesInputAfter(earlier: BilledRequest, body: Record<string, unknown>): number | undefined {
  if (!plain(earlier?.body) || !plain(body) || !Number.isSafeInteger(earlier.inputTokens) || earlier.inputTokens <= 0) return undefined;
  let shared = messagesShared(earlier.body, body);
  if (shared === undefined) return undefined;
  const messages = list(body.messages);
  if (plain(earlier.clientBody)) shared = Math.max(shared, messagesShared(earlier.clientBody, body) ?? 0);
  const added = messagesAdded(messages.slice(shared), body.model);
  return added === undefined ? undefined : earlier.inputTokens + sharedReasoningBytes("messages", messages, shared, plain(earlier.clientBody)) + added;
}

/** How many of `before`'s messages `after` carries unchanged from its first, as the model reads them (`readOf`): undefined
 *  when the two differ in anything but their messages and the fields that bill no input (`UNBILLED_FIELDS`). */
function messagesShared(before: Record<string, unknown>, after: Record<string, unknown>): number | undefined {
  const fields = new Set([...Object.keys(before), ...Object.keys(after)].filter((name) => !UNBILLED_FIELDS.has(name)));
  for (const name of fields) if (readOf(name, before[name]) !== readOf(name, after[name])) return undefined;
  const earlier = list(before.messages);
  const later = list(after.messages);
  let shared = 0;
  while (shared < earlier.length && shared < later.length && readOf(undefined, earlier[shared]) === readOf(undefined, later[shared])) shared += 1;
  return shared;
}

/** Whether `count` is a token count above 0. */
const tokens = (count: unknown): count is number => Number.isSafeInteger(count) && (count as number) > 0;

/**
 * Of a Messages `body`'s input, the tokens Anthropic is expected to read from its cache after `earlier`, the session's
 * last request on the same model that the provider billed: what `earlier` read from and wrote to the cache, when `body`
 * carries all of `earlier` (its system prompt, tools and every one of its messages, unchanged, as the model reads them,
 * then messages of its own). Where `earlier` carried the host's note (`clientBody`) and `body` carries the client's own
 * body whole, what `earlier` read alone. Undefined (none of it priced as cached) when `body` drops or edits any other of
 * `earlier`'s messages, or when `earlier` reported no cache read or write (no cache marker, or one the provider ignored).
 *
 * Why that figure: Anthropic caches a request's prefix up to each of its cache markers, and a later request whose prefix
 * matches reads it back (Anthropic's prompt caching guide). What `earlier` read and wrote is what its markers covered, so
 * after it the cache holds that much of `body`'s prefix. It is an expectation, never a bound: the entry may have been
 * evicted, or `body`'s markers may sit too far past `earlier`'s for the provider to look back to them. Such a miss costs
 * more than the cap held for the request, and a host that prices "expected" absorbs the difference (kernel/cap price.ts).
 */
export function messagesCachedAfter(earlier: BilledRequest, body: Record<string, unknown>): number | undefined {
  if (!plain(earlier?.body) || !plain(body)) return undefined;
  return reportedCached(earlier, (before) => messagesShared(before, body) === list(before.messages).length);
}

/** What a request that carries `earlier` whole is expected to read from the cache, by what `earlier`'s answer reported:
 *  what it read and wrote, or, where the request carries only the client's body of it (`clientBody`), what it read.
 *  `carries`: whether the request holds that body whole. */
function reportedCached(earlier: BilledRequest, carries: (before: Record<string, unknown>) => boolean): number | undefined {
  const read = tokens(earlier.cacheRead) ? earlier.cacheRead : 0;
  const cached = read + (tokens(earlier.cacheWrite) ? earlier.cacheWrite : 0);
  if (cached > 0 && carries(earlier.body)) return cached;
  // The earlier request carried the host's note in its last user message (clientBody): its cache write ends past the
  // note, which this one does not carry. What it read came from the request before it, ending before its own last
  // message, so this one reads that.
  if (read > 0 && plain(earlier.clientBody) && carries(earlier.clientBody)) return read;
  return undefined;
}

/**
 * Of a Responses `body`'s input, the tokens OpenAI is expected to read from its cache after `earlier`, the session's last
 * request on the same model that the provider billed: `earlier`'s whole billed input, rounded down to OpenAI's 128-token
 * steps, when `body` is `earlier` with input items appended (as `responsesInputAfter` reads it) and that input is at least
 * the 1,024 tokens OpenAI caches. Undefined otherwise (none of it priced as cached).
 *
 * Why that figure: OpenAI caches every request's prefix of 1,024 tokens or more on its own, with no marker, and a later
 * request that begins with it reads the cached part, in steps of 128 tokens (OpenAI's prompt caching guide). An answer
 * reports what it read, never what it wrote, so the figure is `earlier`'s whole input. It is an expectation, never a
 * bound: the entry may have been evicted, or the request routed to a machine without it. Such a miss costs more than
 * the cap held for the request, and a host that prices "expected" absorbs the difference (kernel/cap price.ts).
 */
export function responsesCachedAfter(earlier: BilledRequest, body: Record<string, unknown>): number | undefined {
  if (!plain(earlier?.body) || !plain(body) || !tokens(earlier.inputTokens)) return undefined;
  let prefix: number | undefined;
  if (responsesAppended(earlier.body, body) !== undefined) prefix = earlier.inputTokens;
  // The earlier request carried the host's note (clientBody), appended after its client's items: this one carries those
  // items, never the note, so its prefix is the earlier input less the note's items, at their bytes (never fewer than
  // their tokens).
  else if (plain(earlier.clientBody) && responsesAppended(earlier.clientBody, body) !== undefined) {
    const note = Buffer.byteLength(JSON.stringify(list(earlier.body.input).slice(list(earlier.clientBody.input).length)), "utf8");
    prefix = earlier.inputTokens - note;
  }
  if (prefix === undefined || prefix < OPENAI_CACHE_LEAST_TOKENS) return undefined;
  return Math.floor(prefix / OPENAI_CACHE_STEP_TOKENS) * OPENAI_CACHE_STEP_TOKENS;
}

/** `responsesCachedAfter` for a process that knows the earlier request by its record alone: its whole input, in OpenAI's
 *  steps. Where it carried the host's note, whose size its record has not, what it read. */
export function responsesCachedAfterRecord({ mark, inputTokens, cached }: RecordedRequest): number | undefined {
  if (mark.noted) return cached;
  return inputTokens < OPENAI_CACHE_LEAST_TOKENS ? undefined : Math.floor(inputTokens / OPENAI_CACHE_STEP_TOKENS) * OPENAI_CACHE_STEP_TOKENS;
}

/**
 * Of a Responses `body`'s input, the tokens its provider is expected to read from its cache after `earlier`, the session's
 * last request on the same model that the provider billed: what `earlier`'s answer reported read from and written to the
 * cache, when `body` is `earlier` with input items appended (as `responsesInputAfter` reads it). Where `earlier` carried
 * the host's note (`clientBody`) and `body` carries the client's own body whole, what `earlier` read alone, as
 * `messagesCachedAfter` reads it. Undefined (none of it priced as cached) otherwise, or when `earlier` reported none.
 *
 * For a route that need not cache a prompt whole, as OpenAI does (`responsesCachedAfter`): a Responses client may reach
 * any provider through a gateway, and only what an answer reported says what that provider cached.
 */
export function responsesReportedCachedAfter(earlier: BilledRequest, body: Record<string, unknown>): number | undefined {
  if (!plain(earlier?.body) || !plain(body)) return undefined;
  return reportedCached(earlier, (before) => responsesAppended(before, body) !== undefined);
}

/** The fields of a Responses body that bill no input, as `UNBILLED_FIELDS` for a Messages body: how much it may answer,
 *  whether it streams, and who asks. Its `input` is compared item by item (`responsesInputAfter`). */
const RESPONSES_UNBILLED_FIELDS: ReadonlySet<string> = new Set(["input", "max_output_tokens", "stream", "metadata"]);

/** The input items `after` appends to `before`'s whole input: undefined when the two differ in any field but their input
 *  and the fields that bill no input (`RESPONSES_UNBILLED_FIELDS`), when either input is not a list, or when `after`'s
 *  does not begin with every item of `before`'s, unchanged. */
function responsesAppended(before: Record<string, unknown>, after: Record<string, unknown>): unknown[] | undefined {
  const fields = new Set([...Object.keys(before), ...Object.keys(after)].filter((name) => !RESPONSES_UNBILLED_FIELDS.has(name)));
  for (const name of fields) if (JSON.stringify(before[name]) !== JSON.stringify(after[name])) return undefined;
  const earlier = before.input;
  const later = after.input;
  if (!Array.isArray(earlier) || !Array.isArray(later) || later.length < earlier.length) return undefined;
  for (let i = 0; i < earlier.length; i++) if (JSON.stringify(earlier[i]) !== JSON.stringify(later[i])) return undefined;
  return later.slice(earlier.length);
}

/**
 * The most input tokens a Responses `body` can be billed for, from an earlier request of its session that the provider
 * billed (`earlier`): that request's billed input (all of its `input_tokens`, the cached ones among them), plus the items
 * `body` appends after the earlier request's whole `input` (the earlier answer's own output items it carries back, a
 * reasoning item, a message, a function or custom tool call, and the tools' outputs) at their bytes, each image among them
 * at the most it is billed as in place of its data's bytes, with the local count's per-item and per-request margin
 * (`LOCAL_COUNT_MARGIN`). Undefined (no figure: the body keeps its other bounds, its local count or its bytes) when the
 * two differ in any field but their input and the fields that bill no input (`max_output_tokens`, `stream`, `metadata`):
 * its instructions, tools, tool choice, reasoning, include, model or any other; when the later input is not the earlier
 * one, item for item, with items appended (an edit, a reorder or a removal of any earlier item); when either input is not
 * a list of items; when the earlier request's figure is not a count; or when the items it appends hold a file (billed by
 * its pages, with no stated bound).
 *
 * The earlier bill covers the shared instructions, tools and input, except for reasoning left out of context.
 * The Responses reasoning guide discusses earlier turns and, on newer models, `reasoning.context`. It does not say
 * whether a developer message ends a turn. After a host note, allow for every shared reasoning item to return at
 * its full bytes, including encrypted content and summaries, even if the later request carries the note too.
 * Appended items use the byte bound (`inputTokensMaxOf`) plus the margins above.
 */
export function responsesInputAfter(earlier: BilledRequest, body: Record<string, unknown>): number | undefined {
  if (!plain(earlier?.body) || !plain(body) || !Number.isSafeInteger(earlier.inputTokens) || earlier.inputTokens <= 0) return undefined;
  const added = responsesAppended(earlier.body, body) ?? (plain(earlier.clientBody) ? responsesAppended(earlier.clientBody, body) : undefined);
  if (added === undefined) return undefined;
  const most = responsesAdded(added, body.model);
  if (most === undefined) return undefined;
  const input = list(body.input);
  return earlier.inputTokens + sharedReasoningBytes("responses", input, input.length - added.length, plain(earlier.clientBody)) + most;
}

/** The most input the items `added` can be billed for: their bytes, each image at the most it is billed as in place of its
 *  data's, and the local count's margin for each item and the request. Undefined when they hold a file. */
function responsesAdded(added: readonly unknown[], model: unknown): number | undefined {
  if (itemsIn(added, "input_file") > 0) return undefined;
  const images = responsesImagesIn(added).reduce((sum, image) => sum + imageTokens(typeof model === "string" ? model : undefined, image) - image.bytes, 0);
  const items = added.length + added.reduce<number>((sum, item) => sum + (plain(item) && item.type === "function_call_output" ? list(item.output).filter(plain).length : 0), 0);
  return Buffer.byteLength(JSON.stringify(added), "utf8") + images + LOCAL_COUNT_MARGIN.perItem * items + LOCAL_COUNT_MARGIN.perRequest;
}

/** The mark of a Responses `body` up to its first `count` input items (all of them by default), read as
 *  `responsesInputAfter` compares two bodies. */
export function responsesInputMark(body: Record<string, unknown>, count = list(body.input).length): InputMark | undefined {
  const fields = Object.keys(body).filter((name) => !RESPONSES_UNBILLED_FIELDS.has(name)).map((name) => [name, JSON.stringify(body[name])] as const);
  return markOf("instructions", fields, list(body.input), count, (item) => JSON.stringify(item));
}

/** `responsesInputAfter` for a request an earlier process sent, known by its record: undefined unless `body` carries every
 *  input item of it, unchanged and first, under the same fields, its instructions aside (afterMark). */
export function responsesInputAfterMark(recorded: RecordedRequest, body: Record<string, unknown>, context: MarkContext = {}): number | PromptChangedBound | undefined {
  return afterMark("responses", recorded, responsesInputMark(body, recorded.mark.items), body.instructions, list(body.input), (added) => responsesAdded(added, body.model), context);
}

/** The conversation a Gemini `generateContent` `body` is a request of (ProviderPolicy.conversationOf): a hash of every
 *  field that bills input but its contents, so agy's turn, its title and its tool rater, sent on one model with their own
 *  system instructions and tools, each read their own last bill (`geminiInputAfter`). */
export function geminiConversation(body: Record<string, unknown>): string | undefined {
  if (!plain(body)) return undefined;
  const fields = Object.keys(body).filter((name) => name !== "contents" && !GEMINI_UNBILLED_FIELDS.has(name)).sort();
  return createHash("sha256").update(JSON.stringify(fields.map((name) => [name, body[name]]))).digest("hex").slice(0, 32);
}

/** The fields of a Gemini `generateContent` body that bill no input: how the answer is generated, and what it filters. */
const GEMINI_UNBILLED_FIELDS: ReadonlySet<string> = new Set(["generationConfig", "safetySettings"]);

/**
 * The most input tokens a Gemini `generateContent` `body` can be billed for, from `earlier`, the session's last request
 * on the same model whose answer reported its whole prompt (`promptTokenCount`, its cached part in it): that bill, the
 * bytes of the contents `body` adds after all of `earlier`'s, and the local count's margin for each added content and the
 * request (`LOCAL_COUNT_MARGIN`); or, where it is less, the same with only the bytes Gemini reads of what it adds (no
 * thought text, no thought signature), a quarter more (`GEMINI_VISIBLE_MARGIN`). Undefined, so the request keeps its byte bound, when `body` is not `earlier` with
 * contents added: any field that bills input (its system instruction, its tools, its tool config, any other but
 * `generationConfig` and `safetySettings`) differs in any byte, or any of `earlier`'s contents is edited, dropped or moved;
 * and when an added content carries an image or a file (`inlineData`, `fileData`), in its parts or a tool result's, which
 * Gemini bills by its size, not its bytes. Where the host placed a note in `earlier` (`clientBody`), `body` is compared with the client's own body:
 * the bill counted the note too, which only adds to the figure.
 *
 * Why that figure: Gemini bills a request's prompt as its system instruction, its tools and each of its contents, each
 * content between its own turn markers, so the earlier request's part of a later one bills as it did then. What the later
 * request adds is bounded as the byte bound bounds any body: a token covers at least one byte, and each added content's
 * JSON keys cover its turn markers. agy (the pinned build) sends each step and each next prompt as the last request with
 * its answer and the new turn appended, every earlier content as it sent it, its thought signatures in place.
 */
export function geminiInputAfter(earlier: BilledRequest, body: Record<string, unknown>): number | undefined {
  const added = geminiAdded(earlier, body);
  return added === undefined ? undefined : geminiBoundAfter(earlier.inputTokens, added);
}

/** `geminiInputAfter`'s figure: the bill `inputTokens`, and the contents `added` after the request it was billed for. */
function geminiBoundAfter(inputTokens: number, added: readonly unknown[]): number {
  const margin = LOCAL_COUNT_MARGIN.perItem * added.length + LOCAL_COUNT_MARGIN.perRequest;
  const every = inputTokens + Buffer.byteLength(JSON.stringify(added), "utf8") + margin;
  const visible = Math.ceil(GEMINI_VISIBLE_MARGIN * (inputTokens + Buffer.byteLength(JSON.stringify(geminiVisible(added)), "utf8") + margin));
  return Math.min(every, visible);
}

/** The mark of a Gemini `body` up to its first `count` contents (all of them by default), read as `geminiInputAfter`
 *  compares two bodies: every field that bills input and each content, byte for byte. No hash without the system
 *  instruction: under another one the body is another conversation (`geminiConversation`), whose record this is not. */
export function geminiInputMark(body: Record<string, unknown>, count = list(body.contents).length): InputMark | undefined {
  const fields = Object.keys(body).filter((name) => name !== "contents" && !GEMINI_UNBILLED_FIELDS.has(name)).map((name) => [name, JSON.stringify(body[name])] as const);
  const mark = markOf("systemInstruction", fields, list(body.contents), count, (content) => JSON.stringify(content));
  return mark && { items: mark.items, hash: mark.hash };
}

/** `geminiInputAfter` for a request an earlier process sent, known by its record: undefined unless `body` carries every
 *  content of it, unchanged and first, under the same fields, and adds no image or file. */
export function geminiInputAfterMark(recorded: RecordedRequest, body: Record<string, unknown>): number | undefined {
  if (!tokens(recorded.inputTokens) || geminiInputMark(body, recorded.mark.items)?.hash !== recorded.mark.hash) return undefined;
  const added = list(body.contents).slice(recorded.mark.items);
  return geminiMediaIn(added) ? undefined : geminiBoundAfter(recorded.inputTokens, added);
}

/**
 * The margin on a Gemini step's bound by what it adds that Gemini reads (`geminiInputAfter`): the last bill, the visible
 * bytes added and the local count's margin, a quarter more. Gemini bills no thought text and no thought signature that a
 * request carries back in its history, so they are not counted: on agy's sessions (the pinned build, through the gateway)
 * a step's bill grew by about its visible bytes or less, its signatures (to 221,250 bytes after a cut) and its thought
 * text adding next to nothing. The quarter covers what that reading could miss, on the whole figure; a step whose every
 * byte is below it keeps that, so the bound is never looser than counting them all.
 */
export const GEMINI_VISIBLE_MARGIN = 1.25;

/** `added` as Gemini reads it for a prompt: each part's thought signature taken out, and a thought part's text emptied. */
function geminiVisible(added: readonly unknown[]): unknown[] {
  return added.map((content) => {
    if (!plain(content)) return content;
    return {
      ...content,
      parts: list(content.parts).map((part) => {
        if (!plain(part)) return part;
        const { thoughtSignature: _signature, ...rest } = part;
        return rest.thought === true && typeof rest.text === "string" ? { ...rest, text: "" } : rest;
      }),
    };
  });
}

/** Of the contents a Gemini `body` adds after `earlier` (`geminiInputAfter`), the bytes of its thought text (parts marked
 *  `thought`) and of its thought signatures, for the input bound's log line (ProviderPolicy.inputAfterParts): what of the
 *  figure Gemini may not bill as a prompt. Undefined where `body` takes no figure from `earlier`. */
export function geminiAfterParts(earlier: BilledRequest, body: Record<string, unknown>): { thoughtBytes: number; signatureBytes: number } | undefined {
  const added = geminiAdded(earlier, body);
  if (added === undefined) return undefined;
  let thoughtBytes = 0;
  let signatureBytes = 0;
  for (const content of added) {
    for (const part of list((content as Record<string, unknown>).parts)) {
      if (!plain(part)) continue;
      if (part.thought === true && typeof part.text === "string") thoughtBytes += Buffer.byteLength(JSON.stringify(part.text), "utf8");
      if (part.thoughtSignature !== undefined) signatureBytes += Buffer.byteLength(JSON.stringify(part.thoughtSignature), "utf8");
    }
  }
  return { thoughtBytes, signatureBytes };
}

/** The contents `body` adds after all of `earlier`'s, where it is `earlier` with contents added (`geminiInputAfter`):
 *  every field that bills input alike, byte for byte, and every earlier content first and unchanged. Undefined otherwise,
 *  and where an added content carries an image or a file, or `earlier` holds no count. */
function geminiAdded(earlier: BilledRequest, body: Record<string, unknown>): unknown[] | undefined {
  const before = earlier?.clientBody ?? earlier?.body;
  if (!plain(before) || !plain(body) || !Number.isSafeInteger(earlier.inputTokens) || earlier.inputTokens <= 0) return undefined;
  const fields = new Set([...Object.keys(before), ...Object.keys(body)].filter((name) => name !== "contents" && !GEMINI_UNBILLED_FIELDS.has(name)));
  for (const name of fields) if (JSON.stringify(before[name]) !== JSON.stringify(body[name])) return undefined;
  if (!Array.isArray(before.contents) || !Array.isArray(body.contents)) return undefined;
  const earlierContents = before.contents;
  const laterContents = body.contents;
  if (laterContents.length < earlierContents.length) return undefined;
  for (let k = 0; k < earlierContents.length; k++) if (JSON.stringify(earlierContents[k]) !== JSON.stringify(laterContents[k])) return undefined;
  const added = laterContents.slice(earlierContents.length);
  return geminiMediaIn(added) ? undefined : added;
}

/** Whether `contents` carry an image or a file, or hold what cannot be read for one. */
function geminiMediaIn(contents: readonly unknown[]): boolean {
  return contents.some((content) => !plain(content) || list(content.parts).some((part) => !plain(part) || geminiMedia(part)));
}

/** Whether a Gemini content part is an image or a file, or a tool result that carries one in its own parts
 *  (`functionResponse.parts`). A tool's arguments and its `response` are read as text, whatever keys they hold. */
function geminiMedia(part: unknown): boolean {
  if (!plain(part)) return false;
  if ("inlineData" in part || "fileData" in part) return true;
  return plain(part.functionResponse) && list(part.functionResponse.parts).some(geminiMedia);
}

/** The image a body's `data` (base64, or a data URL) carries: the bytes it takes, and its size when its header says it.
 *  Anything else (an http URL, a file id): no bytes, no size. */
export function imageInputOf(data: unknown): ImageInput {
  if (typeof data !== "string") return { bytes: 0 };
  const base64 = /^data:[^,]*;base64,/i.exec(data);
  if (data.startsWith("data:") && !base64) return { bytes: 0 };
  const payload = base64 ? data.slice(base64[0].length) : data;
  // A URL the provider fetches is billed by the image it finds, and only its own bytes are in the body.
  if (!base64 && /^[a-z][a-z0-9+.-]*:\/\//i.test(data)) return { bytes: 0 };
  const size = imageSizeOf(payload);
  // Its whole string, once JSON writes it: base64 and a data URL's prefix need no escaping.
  return { bytes: Buffer.byteLength(JSON.stringify(data), "utf8") - 2, ...(size ?? {}) };
}
