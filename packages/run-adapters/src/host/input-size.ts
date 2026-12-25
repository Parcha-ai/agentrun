import type { InputSize } from "../booking.js";
import { imageInputOf, messagesImagesIn, responsesEscapedBytes, responsesImagesIn } from "./overhead.js";
import type { ProviderPolicy } from "./proxy.js";

const isPlain = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** Parts that carry a file, audio or video, which no policy gives a figure for. */
const UNSIZED_PARTS: ReadonlySet<string> = new Set(["input_file", "input_audio", "file", "audio", "video", "audio_url", "video_url", "image_url"]);
/** Keys that hold a tool's definitions or its own data: text to the model, whatever they look like. */
const DATA_KEYS: ReadonlySet<string> = new Set(["tools", "args", "response"]);

/** Whether `value` holds media whose billed size is unknown here. A tool call's arguments are not read. */
function unsizedMedia(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(unsizedMedia);
  if (!isPlain(value)) return false;
  if (typeof value.type === "string" && UNSIZED_PARTS.has(value.type)) return true;
  if (value.type === "document" && !(isPlain(value.source) && (value.source.type === "text" || value.source.type === "content"))) return true;
  if ("fileData" in value) return true;
  if (isPlain(value.inlineData) && !/^image\//i.test(String(value.inlineData.mimeType))) return true;
  return Object.entries(value).some(([key, held]) => !DATA_KEYS.has(key) && !(key === "input" && value.type === "tool_use") && unsizedMedia(held));
}

/** The pictures a body carries, read where each API reads one, as its policy's overhead reads them. */
function picturesIn(body: Record<string, unknown>): readonly { bytes: number }[] {
  const gemini = [...list(body.contents), body.systemInstruction].flatMap((content) => (isPlain(content) ? list(content.parts) : []))
    .flatMap((part) => (isPlain(part) && isPlain(part.functionResponse) ? [part, ...list(part.functionResponse.parts)] : [part]))
    .flatMap((part) => (isPlain(part) && isPlain(part.inlineData) ? [imageInputOf(part.inlineData.data)] : []));
  return [...messagesImagesIn(body.messages), ...responsesImagesIn(body.input), ...gemini];
}

/** The estimated input tokens of a request with body `body`, sent as `sent`: its text at 4 ASCII bytes a token and one
 *  token for each other character, rounded up once, and beside it what its policy says the provider adds, each picture
 *  at the policy's figure in place of its data. `byteBound` is the body's bytes and the policy's figure, as measured.
 *  Undefined: media the policy gives no figure for, or no figure at all. */
export function textInputSize(policy: ProviderPolicy, body: Record<string, unknown>, sent: string, byteBound: number | undefined): InputSize | undefined {
  try {
    if (unsizedMedia(body)) return undefined;
    if (byteBound === undefined) return undefined;
    const pictures = picturesIn(body);
    if (pictures.length && !policy.serverInputOverhead) return undefined;
    const data = pictures.reduce((sum, picture) => sum + picture.bytes, 0);
    // A Responses policy's figure takes the JSON escapes off the byte bound: the estimate counts the body as sent.
    const added = policy.serverInputOverhead ? Math.max(0, byteBound - Buffer.byteLength(sent, "utf8") + data + responsesEscapedBytes(body)) : 0;
    // UTF-8: a byte under 0x80 is an ASCII character, one of 0xC0 or more starts any other.
    let ascii = 0;
    let other = 0;
    for (const byte of Buffer.from(sent, "utf8")) {
      if (byte < 0x80) ascii += 1;
      else if (byte >= 0xc0) other += 1;
    }
    const n = Math.ceil(Math.max(0, ascii - data) / 4 + other) + added;
    return Number.isSafeInteger(n) && n > 0 ? { by: "text", n } : undefined;
  } catch {
    return undefined;
  }
}
