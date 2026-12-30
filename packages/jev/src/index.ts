import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { APIConnectionError, APIError, APITimeoutError, Image, TypeSafeClient } from "@typesafe-ai/sdk";
import type { Fetch, RequestOptions, SystemOneRequest } from "@typesafe-ai/sdk";
import { validateAnswers, SystemOneError, isSystemOneResponseReason, checkCapabilities, DecisionProviderError, imageDimensions } from "@parcha/agentrun-dsl";
import type { WorkflowDeps, SystemOneResponseReason, DecisionProvider, DecisionProviderErrorCode, DecisionStateCut, DecisionStateSent } from "@parcha/agentrun-dsl";

/** Injectable client boundary. Custom clients must honor signal and disable their own retries. */
export interface JevClient {
  systemOne(request: SystemOneRequest, options: RequestOptions): PromiseLike<unknown>;
}

/** Where Jev is reached: TypeSafe's own API (default) or OpenRouter's System One path. */
export type JevProvider = "typesafe" | "openrouter";
const keyVariable: Record<JevProvider, string> = { typesafe: "TYPESAFE_API_KEY", openrouter: "OPENROUTER_API_KEY" };
const OPENROUTER_BASE_URL = "https://openrouter.ai/api";
/** jevProvider estimates TypeSafe calls at the standard Jev rate, excluding temporary discounts.
 *  See https://docs.typesafe.ai/models. */
export const JEV_PUBLISHED_PRICING = Object.freeze({ inputUsdPerMillionTokens: 0.042, outputUsdPerMillionTokens: 0 });
const TYPESAFE_DEFAULT_MODEL = "jev-1.16.0";
const OPENROUTER_DEFAULT_MODEL = "typesafe/jev-1.16";

/** The provider an environment's keys select: OpenRouter only when `OPENROUTER_API_KEY` is set and `TYPESAFE_API_KEY` is not. The runner itself never reads this. */
export function jevProviderFromEnv(env: Record<string, string | undefined> = process.env): JevProvider {
  const isSet = (name: string) => typeof env[name] === "string" && env[name]!.trim().length > 0;
  return isSet(keyVariable.openrouter) && !isSet(keyVariable.typesafe) ? "openrouter" : "typesafe";
}

/** A still image a request carries: PNG or JPEG file bytes and the type they are. The runner builds the SDK's image from it and sends it as a multipart file part. */
export interface JevImage {
  bytes: Uint8Array;
  mime: "image/png" | "image/jpeg";
}

type RunJudge = NonNullable<WorkflowDeps["runJudge"]>;
/** What one call to the runner takes: the interpreter's `runJudge` parameters, plus the images the request carries and an optional model for this call.
 *  `assets` maps each reference, a string that appears literally in `state` or in a question's `instructions` or `criteria` (`"<photo>"`), to its image;
 *  every reference must appear, and a Box question needs at least one image. */
export type JevJudgeParams = Parameters<RunJudge>[0] & {
  assets?: Record<string, JevImage>;
  /** Names the model for this call, over the runner's `model`. A Box question needs `jev-1.14.0` (or later) or `jev-preview` by name; the TypeSafe default supports Box. An explicit `jev-latest` is refused for Box regardless of its target. */
  model?: string;
};
/** The typed answers (choice, noul, score with their probabilities; box with its edges and confidence), the model that answered, its token usage, and
 *  the cost: the provider's reported cost, else the host's configured price applied to the counted tokens, else null. */
export type JevJudgeResult = Awaited<ReturnType<RunJudge>>;
/** The judge `createJevRunner` returns, and the port a host passes to a package that asks Jev about images without importing the SDK. */
export type JevJudge = (params: JevJudgeParams) => Promise<JevJudgeResult>;

const IMAGE_HEADER = "TypeSafe-Danger-Zone-Images";
/** Jev's context, in tokens, per https://docs.typesafe.ai/models (Jev 1.13, 1.14 and 1.16): the
 *  state plus any one question (`perQuestion`) and the state plus all its questions (`perRequest`). A request sent with
 *  the long-context header has `long` for both. Past them Jev answers HTTP 400 `max_tokens_exceeded`. */
export const JEV_CONTEXT_TOKENS = Object.freeze({ perQuestion: 32_000, perRequest: 64_000, long: 262_000 });
const LONG_CONTEXT_HEADER = "TypeSafe-Danger-Zone-Long-Context";
/** Tokens kept free under each limit for the words Jev frames a state and its questions in. */
const FRAME_TOKENS = 1_000;
/** What ends a state value cut to fit Jev's context, so Jev reads that it saw only the start. */
export const JEV_CUT_MARK = " [cut]";
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
/** The longest side, in pixels, Jev takes an image at: TypeSafe answers HTTP 400 "Invalid image dimensions." past it, on its
 *  own API and through OpenRouter alike (live, 2026-10-30: 1568x400 answered, 1569x400 refused, area no factor). */
export const JEV_MAX_IMAGE_SIDE_PX = 1568;
const MAX_REFERENCE_BYTES = 1024;
/** The longest delay a Node timer accepts. */
const MAX_TIMER_MS = 2_147_483_647;
const BOX_MODEL = TYPESAFE_DEFAULT_MODEL;
/** Models that answer a Box question: Jev 1.14 and later by name, and the preview alias. The check is by name, so `jev-latest` is refused whatever version it points at. */
function answersBox(model: string): boolean {
  if (model === "jev-preview") return true;
  const version = /^jev-(\d+)\.(\d+)(?:\.\d+)?$/.exec(model);
  return version !== null && (Number(version[1]) > 1 || (Number(version[1]) === 1 && Number(version[2]) >= 14));
}
/** Every string value of a JSON value, not its keys. */
function* stringValues(value: unknown): Generator<string> {
  if (typeof value === "string") yield value;
  else if (Array.isArray(value)) for (const each of value) yield* stringValues(each);
  else if (isRecord(value)) for (const each of Object.values(value)) yield* stringValues(each);
}
const startsWith = (bytes: Uint8Array, prefix: number[]) => prefix.every((byte, index) => bytes[index] === byte);
const imageMagic: Record<JevImage["mime"], number[]> = { "image/png": [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "image/jpeg": [0xff, 0xd8, 0xff] };

export interface JevOptions {
  /** `typesafe` (default) or `openrouter`. OpenRouter sets the API root and the default model (`typesafe/jev-1.16`); its key is `apiKey` or `OPENROUTER_API_KEY`. Cannot be combined with `client`. */
  provider?: JevProvider;
  apiKey?: string;
  /** API root, without /v1/systemone; useful for an explicitly configured gateway. */
  baseURL?: string;
  fetch?: Fetch;
  /** When supplied, owns credentials and transport; cannot be combined with apiKey/baseURL/fetch. */
  client?: JevClient;
  /** Defaults to `jev-1.16.0` on TypeSafe. A model named on the call takes precedence. */
  model?: string;
  signal?: AbortSignal;
  /** null disables the adapter deadline; requires a cancellation-only host client. */
  timeoutMs?: number | null;
  /** Optional host guard on serialized UTF-8 JSON state; null or omission disables it. */
  maxStateBytes?: number | null;
  /** Send a request that may not fit Jev's default context with TypeSafe's long-context header (262k tokens), so it is
   *  answered whole. On by default on TypeSafe's route; OpenRouter documents no long context, so there it is off and
   *  cannot be turned on. Off, such a request's longest state values are cut to fit the default context. */
  longContext?: boolean;
  /** Attempts for a request that never reached Jev, or a 429 that says when to retry (default 3). */
  maxAttempts?: number;
  /** Also retry a 408, a 5xx and a connection lost after the request was sent, as earlier versions did. Such a retry can
   *  re-send a request Jev answered and billed. Off by default: those fail `outcome_unknown` after one attempt. */
  retryAfterSend?: boolean;
  retryBaseMs?: number;
  retryMaxMs?: number;
  /** Explicit estimate, used when the provider reports no cost; unknown prices are never silently treated as free. */
  pricing?: { inputUsdPerMillionTokens: number; outputUsdPerMillionTokens: number };
}

/** `outcome_unknown`: the request was sent and its outcome is not known (a 408, a 5xx, a connection lost after sending). It
 *  may have been answered and billed, so it is not sent again, and its cost is unknown. */
export type JevErrorCode = "configuration" | "invalid_request" | "invalid_response" | "http" | "connection" | "aborted" | "timeout" | "outcome_unknown";
const adapterResponseReasons = ["response_shape", "token_usage", "model_identifier", "cost_range", "answer_validation", "max_tokens_exceeded"] as const;
export type JevResponseReason = SystemOneResponseReason | typeof adapterResponseReasons[number];
export function isJevResponseReason(value: unknown): value is JevResponseReason {
  return isSystemOneResponseReason(value) || typeof value === "string" && (adapterResponseReasons as readonly string[]).includes(value);
}
export type JevResponseDiagnostic = { reason: JevResponseReason };
export type JevRequestDiagnostic = {
  reason: "invalid_state" | "state_too_large" | "invalid_questions" | "invalid_assets" | "unsupported_model" | "unsupported_provider" | "over_context";
  label?: string;
  stateBytes?: number;
  maxStateBytes?: number;
};
/** The provider's machine-readable error fields. Message text is never read into them. */
export type JevProviderDiagnostic = {
  type?: string;
  code?: string;
  errorType?: string;
};

/** Deliberately excludes provider bodies, headers, input state, and underlying causes. */
export class JevError extends Error {
  readonly responseDiagnostic?: JevResponseDiagnostic;
  readonly providerType?: string;
  readonly providerCode?: string;
  readonly providerErrorType?: string;
  /** The state the request held as sent, and the values cut, when it was cut to fit Jev's context before sending: a
   *  decision receipt records it (jevProvider passes it on as the DecisionProviderError's `stateSent`). */
  stateSent?: DecisionStateSent;
  constructor(readonly code: JevErrorCode, message: string, readonly attempts: number = 0, readonly status?: number,
    readonly requestDiagnostic?: JevRequestDiagnostic, responseDiagnostic?: JevResponseDiagnostic,
    providerDiagnostic?: JevProviderDiagnostic) {
    super(message);
    this.name = "JevError";
    if (isJevResponseReason(responseDiagnostic?.reason)) this.responseDiagnostic = { reason: responseDiagnostic.reason };
    const providerType = providerToken(providerDiagnostic?.type);
    const providerCode = providerToken(providerDiagnostic?.code);
    const providerErrorType = providerToken(providerDiagnostic?.errorType, true);
    if (providerType !== undefined) this.providerType = providerType;
    if (providerCode !== undefined) this.providerCode = providerCode;
    if (providerErrorType !== undefined) this.providerErrorType = providerErrorType;
  }
}

/** Failures a request meets before it is sent: no DNS answer, no connection, no TLS handshake. Any other is after. */
const BEFORE_SENDING = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT",
  "CERT_HAS_EXPIRED", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "ERR_TLS_CERT_ALTNAME_INVALID"]);
/** Whether a transport failure provably happened before the request was sent, read from its causes. */
function neverSent(error: unknown): boolean {
  for (let cause: unknown = error, depth = 0; isRecord(cause) || cause instanceof Error; cause = (cause as { cause?: unknown }).cause, depth++) {
    const code = (cause as { code?: unknown }).code;
    if (typeof code === "string" && BEFORE_SENDING.has(code)) return true;
    if (depth >= 4) break;
  }
  return false;
}

const requireConfig = (condition: boolean, message: string): void => {
  if (!condition) throw new JevError("configuration", message);
};
const isTimerMs = (n: number, allowZero = false): boolean => Number.isSafeInteger(n) && n >= (allowZero ? 0 : 1) && n <= MAX_TIMER_MS;
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const isTokenCount = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
/** A bounded machine token, never free text. Provider `error_type` values are lower-case identifiers. */
function providerToken(value: unknown, lowerCase = false, sensitiveValue?: string): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > 64 ||
      (sensitiveValue && value.includes(sensitiveValue))) return undefined;
  return (lowerCase ? /^[a-z][a-z0-9_.-]*$/ : /^[A-Za-z0-9][A-Za-z0-9_.-]*$/).test(value) ? value : undefined;
}
/** Read typed fields from one JSON object, without accepting free text as a field value. */
function providerFields(body: Record<string, unknown>, sensitiveValue?: string): JevProviderDiagnostic {
  const nested = isRecord(body.error) ? body.error : undefined;
  const detail = isRecord(body.detail) ? body.detail : undefined;
  return {
    type: providerToken(body.type ?? nested?.type, false, sensitiveValue),
    code: providerToken(body.code ?? nested?.code, false, sensitiveValue),
    errorType: providerToken(detail?.error_type, true, sensitiveValue),
  };
}
/** A broker can put the vendor's JSON object in `message`; read only its typed fields, never the message itself. */
function wrappedProviderFields(message: unknown, sensitiveValue?: string): JevProviderDiagnostic | undefined {
  if (typeof message !== "string" || message.length < 2 || message.length > 16_384) return undefined;
  try {
    const body: unknown = JSON.parse(message);
    return isRecord(body) ? providerFields(body, sensitiveValue) : undefined;
  } catch {
    return undefined;
  }
}
function directProviderErrorType(error: APIError, sensitiveValue?: string): string | undefined {
  return isRecord(error.body) ? providerFields(error.body, sensitiveValue).errorType : undefined;
}
function providerDiagnostic(error: APIError, sensitiveValue?: string): JevProviderDiagnostic | undefined {
  const body = error.body;
  if (!isRecord(body)) return undefined;
  const direct = providerFields(body, sensitiveValue);
  const nested = isRecord(body.error) ? body.error : undefined;
  const wrapped = wrappedProviderFields(nested?.message, sensitiveValue) ??
    wrappedProviderFields(body.message, sensitiveValue);
  const diagnostic = {
    type: direct.type ?? wrapped?.type,
    code: direct.code ?? wrapped?.code,
    errorType: direct.errorType ?? wrapped?.errorType,
  };
  return diagnostic.type === undefined && diagnostic.code === undefined && diagnostic.errorType === undefined ? undefined : diagnostic;
}

function abortable<T>(promise: PromiseLike<T>, signal: AbortSignal, error: () => JevError): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => { signal.removeEventListener("abort", abort); reject(error()); };
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve(promise).then(
      value => { signal.removeEventListener("abort", abort); if (signal.aborted) reject(error()); else resolve(value); },
      failure => { signal.removeEventListener("abort", abort); reject(signal.aborted ? error() : failure); },
    );
    if (signal.aborted) abort();
  });
}

async function wait(ms: number, signal: AbortSignal, error: () => JevError): Promise<void> {
  try {
    await sleep(ms, undefined, { signal });
  } catch {
    throw error();
  }
}

/** A server's Retry-After in milliseconds from now, given as delta-seconds or an HTTP date; undefined when absent or unparseable. */
function retryAfterMs(headers: unknown): number | undefined {
  const value = headers instanceof Headers ? headers.get("retry-after")?.trim() : undefined;
  if (!value) return undefined;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

/** What one call sends: the request, the body its hash is taken over, and the image header when it carries an image or a Box. All of it is
 *  checked before anything is sent: a request that cannot be valid throws the `invalid_request` JevError that names why. */
function prepareRequest(params: JevJudgeParams, model: string, maxStateBytes: number | null, provider: JevProvider, longContext: boolean): { request: SystemOneRequest; body: string; headers?: Record<string, string>; sent?: DecisionStateSent } {
  let body: string;
  let request: SystemOneRequest;
  const invalid = (reason: JevRequestDiagnostic['reason'], message: string, stateBytes?: number) => new JevError(
    "invalid_request", message, 0, undefined, { reason,
      ...(typeof params.label === "string" ? { label: params.label.slice(0, 200) } : {}),
      ...(stateBytes === undefined || maxStateBytes === null ? {} : { stateBytes, maxStateBytes }) });
  const state = params.state;
  let serializedState: string;
  try {
    // The SDK refuses a request with no state, so a null or missing state is refused here, before anything is sent.
    if (typeof state !== "string" && (typeof state !== "object" || state === null)) throw new Error();
    serializedState = JSON.stringify(state);
    if (typeof serializedState !== "string") throw new Error();
  } catch {
    throw invalid("invalid_state", "Jev state must be JSON-serializable text, an object or an array.");
  }
  const stateBytes = Buffer.byteLength(serializedState, "utf8");
  if (maxStateBytes !== null && stateBytes > maxStateBytes) throw invalid("state_too_large",
    `Jev assembled state is ${stateBytes} UTF-8 bytes; configured host limit is ${maxStateBytes} bytes. No request was sent.`, stateBytes);
  const callModel = params.model ?? model;
  if (typeof callModel !== "string" || callModel.trim().length === 0) throw invalid("unsupported_model", "model must be a nonempty string; no request was sent.");
  try {
    body = JSON.stringify({ state: JSON.parse(serializedState), model: callModel, questions: params.questions });
    request = JSON.parse(body) as SystemOneRequest;
    if (!isRecord(request.questions) || Object.keys(request.questions).length === 0) throw new Error();
  } catch {
    throw invalid("invalid_questions", "Jev requires a nonempty JSON question map; no request was sent.");
  }
  const given = params.assets ?? {};
  if (!isRecord(given)) throw invalid("invalid_assets", "assets must map each reference to an image; no request was sent.");
  const references = Object.keys(given);
  // Images and Box questions: validated whole before any send; the header goes with exactly these requests.
  const hasBox = Object.values(request.questions).some(question => isRecord(question) && question.type === "box");
  const carriesImage = references.length > 0;
  if ((carriesImage || hasBox) && provider !== "typesafe") throw invalid("unsupported_provider", "Images and Box questions are sent to TypeSafe's own API only: OpenRouter refuses the multipart body the TypeSafe SDK sends them in. For Jev with images through OpenRouter, use the openrouter decision provider with model typesafe/jev-1.14. No request was sent.");
  if (hasBox && !answersBox(callModel)) throw invalid("unsupported_model", `For a Box question, use the default ${BOX_MODEL} or name jev-1.14.0 or later, or jev-preview. The jev-latest alias is refused whatever version it points at. No request was sent.`);
  if (hasBox && !carriesImage) throw invalid("invalid_assets", "A Box question locates something in an image, and the request carries none. No request was sent.");
  let assets: Record<string, Image> | undefined;
  let assetDigests: Record<string, { sha256: string; mime: string; bytes: number }> | undefined;
  // The context the images take: each use of a reference adds its image again (https://docs.typesafe.ai/images).
  let imageTokens = 0, imageUses = 0;
  // No prototype: a question named __proto__ or constructor must read its own count, not an inherited object.
  const held: ImageTokens = { state: 0, questions: Object.create(null) as Record<string, number> };
  if (carriesImage) {
    // A reference is replaced where it sits inside a string value of the state, an instruction or a criterion; keys (question ids, option names) are never replaced.
    const stateTexts = [...stringValues(request.state)];
    const questionTexts = Object.entries(request.questions).map(([id, question]) => [id, isRecord(question) ? [...stringValues(question.instructions), ...stringValues(question.criteria)] : []] as const);
    const usesIn = (texts: readonly string[], reference: string) => texts.reduce((count, text) => count + text.split(reference).length - 1, 0);
    for (const [id] of questionTexts) held.questions[id] = 0;
    assets = Object.create(null) as Record<string, Image>; assetDigests = Object.create(null) as Record<string, { sha256: string; mime: string; bytes: number }>;
    for (const reference of references) {
      const image = given[reference];
      const sound = reference.length > 0 && Buffer.byteLength(reference, "utf8") <= MAX_REFERENCE_BYTES && !/["\\\u0000-\u001f]/.test(reference)
        && isRecord(image) && image.bytes instanceof Uint8Array && (image.mime === "image/png" || image.mime === "image/jpeg")
        && image.bytes.byteLength > 0 && image.bytes.byteLength <= MAX_IMAGE_BYTES && startsWith(image.bytes, imageMagic[image.mime]);
      if (!sound) throw invalid("invalid_assets", `Each image is a PNG or JPEG file of at most ${MAX_IMAGE_BYTES / 1024 / 1024} MiB, with bytes that are that type and a plain reference. No request was sent.`);
      const stateUses = usesIn(stateTexts, reference);
      const uses = stateUses + questionTexts.reduce((count, [, texts]) => count + usesIn(texts, reference), 0);
      if (uses === 0) throw invalid("invalid_assets", "Every image reference must appear in the state or a question. No request was sent.");
      const size = imageDimensions(image.bytes);
      if (size === null) throw invalid("invalid_assets", `The image ${reference} has no width and height its header can be read from. No request was sent.`);
      if (size.width > JEV_MAX_IMAGE_SIDE_PX || size.height > JEV_MAX_IMAGE_SIDE_PX) throw invalid("invalid_assets",
        `The image ${reference} is ${size.width}x${size.height} px; Jev takes at most ${JEV_MAX_IMAGE_SIDE_PX} px on each side. Render it smaller (a letter page at 140 dpi is 1190x1540). No request was sent.`);
      const each = jevImageTokens(size.width, size.height);
      held.state += stateUses * each;
      for (const [id, texts] of questionTexts) held.questions[id] += usesIn(texts, reference) * each;
      imageTokens += uses * each;
      imageUses += uses;
      assets[reference] = new Image(image.bytes);
      assetDigests[reference] = { sha256: createHash("sha256").update(image.bytes).digest("hex"), mime: image.mime, bytes: image.bytes.byteLength };
    }
  }
  // Jev's context: a request that may not fit the default goes with the long-context header; one that may not fit that
  // either has its longest state values cut. Never sent over it: Jev would refuse it whole (HTTP 400 max_tokens_exceeded).
  const fit = fitContext(request.state, request.questions, longContext, references, held);
  const context = longContext ? JEV_CONTEXT_TOKENS.long : JEV_CONTEXT_TOKENS.perQuestion;
  if (fit === null) throw invalid("over_context", imageTokens > 0
    ? `Jev's questions and the request's ${imageUses} image use${imageUses === 1 ? "" : "s"} (held at ${imageTokens} tokens, each use of a reference adding its image again), with the state's names and shape, are over its ${context}-token context even with every state value cut; send fewer or smaller images, or ask fewer or shorter questions. No request was sent.`
    : `Jev's questions, with the state's names and shape, are over its ${context}-token context even with every state value cut; ask fewer or shorter questions. No request was sent.`);
  const sent: DecisionStateSent | undefined = fit.cut.length ? { state: fit.state, cut: fit.cut } : undefined;
  if (sent) request = { ...request, state: fit.state as SystemOneRequest["state"] };
  // The hash names a long-context request as one: the same state and questions without the header are another request.
  const long = fit.long ? { long_context: true } : {};
  if (fit.long || sent) body = JSON.stringify({ ...request, ...long });
  if (carriesImage) {
    // The hash names the images by their own digests, so it identifies the request that was sent without holding the bytes.
    body = JSON.stringify({ ...request, ...long, assets: assetDigests });
    request = { ...request, assets };
  }
  const headers = { ...(carriesImage || hasBox ? { [IMAGE_HEADER]: "true" } : {}), ...(fit.long ? { [LONG_CONTEXT_HEADER]: "true" } : {}) };
  return { request, body, ...(Object.keys(headers).length ? { headers } : {}), ...(sent ? { sent } : {}) };
}

/** UTF-8 bytes of `value`'s JSON. A token is at least one byte of text, so a request's bytes bound its text's tokens from
 *  above. Images are held apart, by their pixels (jevImageTokens). */
const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");

/** The side of the pixel square a request's context is held one token for, in each image it carries. */
const IMAGE_PATCH_PX = 14;
/** The tokens a request's context is held for one use of a `width` x `height` image: one per 14x14-pixel patch, each side
 *  rounded up, so a full-size image (1568x1568) is held 12,544. TypeSafe publishes no figure (its images page, read
 *  2026-11-16: "We'll be providing guidance on estimating image token usage soon"), only that image tokens count toward
 *  the context and each use of a reference adds the image again. So this is a bound, not an estimate: four times the
 *  tokens of a vision encoder that merges 2x2 patches of 14 pixels (28x28 pixels a token, as Qwen2-VL), and about 3.8
 *  times Claude's 750 square pixels a token at the same 1568-pixel side limit. */
export function jevImageTokens(width: number, height: number): number {
  return Math.ceil(width / IMAGE_PATCH_PX) * Math.ceil(height / IMAGE_PATCH_PX);
}

/** RFC 6901 JSON Pointer of a key path. */
const pointer = (path: readonly (string | number)[]): string => path.map(key => `/${String(key).replace(/~/g, "~0").replace(/\//g, "~1")}`).join("");

/** The tokens a request's images are held for, every use of a reference counted: in the state, and in each question by id. */
type ImageTokens = { state: number; questions: Record<string, number> };

/** What a request sends for `state` and `questions` to stay inside Jev's context (JEV_CONTEXT_TOKENS), measured by the
 *  bytes that bound its text's tokens, with `imageTokens` (its images, every use) held apart: the state as is when it fits
 *  the default context; else, with `longContext`, as is under the long-context header (`long`) when it fits that; else its
 *  string values cut, longest first, to one common length each ends at (JEV_CUT_MARK), as long as the room left allows,
 *  each one cut named by its place, its bytes and its bytes as sent (`cut`). A string holding an image reference is never
 *  cut. Null when even every value cut would not fit: the questions and images alone are too long. */
function fitContext(state: unknown, questions: Record<string, unknown>, longContext: boolean, keep: readonly string[], images: ImageTokens): { state: unknown; long: boolean; cut: DecisionStateCut[] } | null {
  const all = jsonBytes(questions);
  const allImages = images.state + Object.values(images.questions).reduce((sum, tokens) => sum + tokens, 0);
  // A question's request holds the state and that question, with the images either names; the whole request holds every use.
  const tightest = (perQuestion: number) => Math.min(perQuestion, ...Object.entries(questions).map(([id, question]) => perQuestion - jsonBytes({ [id]: question }) - images.state - (images.questions[id] ?? 0)));
  const room = (perQuestion: number, perRequest: number) => Math.min(tightest(perQuestion) , perRequest - all - allImages) - FRAME_TOKENS;
  const bytes = jsonBytes(state);
  const normal = room(JEV_CONTEXT_TOKENS.perQuestion, JEV_CONTEXT_TOKENS.perRequest);
  if (bytes <= normal) return { state, long: false, cut: [] };
  const limit = longContext ? room(JEV_CONTEXT_TOKENS.long, JEV_CONTEXT_TOKENS.long) : normal;
  if (bytes <= limit) return { state, long: longContext, cut: [] };
  const cutAt = (cap: number, cuts?: DecisionStateCut[]) => {
    const walk = (value: unknown, path: (string | number)[]): unknown => {
      if (typeof value === "string") {
        const sent = cutText(value, cap, keep);
        if (cuts && sent !== value) cuts.push({ path: pointer(path), bytes: Buffer.byteLength(value, "utf8"), sent_bytes: Buffer.byteLength(sent, "utf8") });
        return sent;
      }
      if (Array.isArray(value)) return value.map((each, index) => walk(each, [...path, index]));
      if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, each]) => [key, walk(each, [...path, key])]));
      return value;
    };
    return walk(state, []);
  };
  if (limit < 0 || jsonBytes(cutAt(0)) > limit) return null;
  // The longest cap that fits: every string longer than it ends at it, so the shortest values (a name, a line) stay whole.
  let fits = 0, over = Math.max(0, ...[...stringValues(state)].map(text => Buffer.byteLength(text, "utf8")));
  while (over - fits > 1) {
    const cap = Math.floor((fits + over) / 2);
    if (jsonBytes(cutAt(cap)) <= limit) fits = cap; else over = cap;
  }
  const cut: DecisionStateCut[] = [];
  return { state: cutAt(fits, cut), long: longContext, cut };
}

/** `text`'s first `cap` UTF-8 bytes (never half a character) and JEV_CUT_MARK, when it is longer than that; else as is. */
function cutText(text: string, cap: number, keep: readonly string[]): string {
  if (Buffer.byteLength(text, "utf8") <= cap + Buffer.byteLength(JEV_CUT_MARK, "utf8") || keep.some(reference => text.includes(reference))) return text;
  let start = Buffer.from(text, "utf8").subarray(0, cap).toString("utf8");
  // A character the cap split decodes as U+FFFD: drop it, unless the text itself has one there.
  if (start.endsWith("�") && !text.startsWith(start)) start = start.slice(0, -1);
  return `${start}${JEV_CUT_MARK}`;
}

/** The runner's result from what the client returned at `attempt`, or the `invalid_response` JevError for the first rule it breaks.
 *  `questions` are the questions as they were sent. */
function readResponse(result: unknown, questions: JevJudgeParams["questions"], body: string, pricing: JevOptions["pricing"], attempt: number): JevJudgeResult {
  const invalid = (reason: JevResponseReason, message: string) => new JevError("invalid_response", message, attempt, undefined, undefined, { reason });
  if (!isRecord(result)) throw invalid("response_shape", "Jev returned an invalid response.");
  const answers = result.answers;
  // Checked against the questions as they were sent: a value JSON cannot carry (an undefined criterion) was never asked.
  try { validateAnswers(questions, answers); }
  catch (error) {
    throw invalid(error instanceof SystemOneError && isSystemOneResponseReason(error.responseReason) ? error.responseReason : "answer_validation",
      "Jev returned invalid answers or probability distributions.");
  }
  const usage = result.usage;
  // Usage carries token counts, a provider-reported cost (USD), or both; a half pair of counts or a bad cost is invalid.
  const counted = isRecord(usage) && isTokenCount(usage.input_tokens) && isTokenCount(usage.output_tokens);
  const reported = isRecord(usage) && usage.cost !== undefined && usage.cost !== null;
  const reportedCost = reported && typeof usage.cost === "number" && Number.isFinite(usage.cost) && usage.cost >= 0 ? usage.cost : undefined;
  const noCounts = isRecord(usage) && usage.input_tokens === undefined && usage.output_tokens === undefined;
  // Accepted: no usage; both counts; or a valid cost with both counts or with neither.
  const usageValid = usage == null || (isRecord(usage) && (reported ? reportedCost !== undefined && (counted || noCounts) : counted));
  if (!usageValid) throw invalid("token_usage", "Jev returned invalid token usage.");
  if (result.model != null && (typeof result.model !== "string" || !result.model.trim())) {
    throw invalid("model_identifier", "Jev returned an invalid model identifier.");
  }
  const metering = counted ? { input_tokens: usage.input_tokens as number, output_tokens: usage.output_tokens as number } : null;
  // The provider's own cost wins; else the configured estimate; else unknown (null), never 0.
  const cost = reportedCost !== undefined ? reportedCost : pricing && metering ? (metering.input_tokens * pricing.inputUsdPerMillionTokens + metering.output_tokens * pricing.outputUsdPerMillionTokens) / 1_000_000 : null;
  if (cost !== null && !Number.isFinite(cost)) throw invalid("cost_range", "Jev cost estimate exceeded the numeric range.");
  return {
    answers, model: typeof result.model === "string" ? result.model : null,
    usage: metering, cost_usd: cost,
    request_sha256: createHash("sha256").update(body).digest("hex"),
  };
}

export function createJevRunner(options: JevOptions = {}): JevJudge {
  const timeoutMs = options.timeoutMs === null ? null : (options.timeoutMs ?? 30_000);
  const maxStateBytes = options.maxStateBytes ?? null;
  const maxAttempts = options.maxAttempts ?? 3;
  const retryAfterSend = options.retryAfterSend === true;
  const retryBaseMs = options.retryBaseMs ?? 500;
  const retryMaxMs = options.retryMaxMs ?? 5_000;
  // A JavaScript caller's `client: null` is no client, the same as an absent one.
  const hostClient = options.client ?? undefined;
  requireConfig(timeoutMs === null || isTimerMs(timeoutMs), `timeoutMs must be null or a positive integer of at most ${MAX_TIMER_MS}.`);
  requireConfig(maxStateBytes === null || (Number.isSafeInteger(maxStateBytes) && maxStateBytes > 0), "maxStateBytes must be null or a positive safe integer.");
  requireConfig(timeoutMs !== null || hostClient !== undefined, "The TypeSafe SDK requires a finite timeout. For timeoutMs: null, supply a cancellation-only host client.");
  requireConfig(Number.isInteger(maxAttempts) && maxAttempts >= 1 && maxAttempts <= 10, "maxAttempts must be an integer from 1 to 10.");
  requireConfig(isTimerMs(retryBaseMs, true) && isTimerMs(retryMaxMs, true) && retryBaseMs <= retryMaxMs, "Retry delays must be nonnegative integers; retryBaseMs cannot exceed retryMaxMs.");
  requireConfig(hostClient === undefined || (options.apiKey === undefined && options.baseURL === undefined && options.fetch === undefined && options.provider === undefined), "Supply either client or transport options, not both.");
  const provider = options.provider ?? "typesafe";
  requireConfig(provider === "typesafe" || provider === "openrouter", "provider must be typesafe or openrouter.");
  requireConfig(options.longContext === undefined || typeof options.longContext === "boolean", "longContext must be true or false.");
  requireConfig(!(options.longContext === true && provider === "openrouter"), "OpenRouter documents no long context for Jev; longContext is TypeSafe's route only.");
  const longContext = options.longContext ?? provider === "typesafe";
  const pricing = options.pricing ? { ...options.pricing } : undefined;
  if (pricing) requireConfig([pricing.inputUsdPerMillionTokens, pricing.outputUsdPerMillionTokens].every(n => Number.isFinite(n) && n >= 0), "Configured token prices must be finite nonnegative numbers.");
  const model = options.model ?? (provider === "openrouter" ? OPENROUTER_DEFAULT_MODEL : TYPESAFE_DEFAULT_MODEL);
  requireConfig(typeof model === "string" && model.trim().length > 0, "model must be a nonempty string.");
  let client: JevClient;
  let apiKey: string | undefined;
  try {
    // A host client owns its credentials. Do not let an ambient, blank SDK key reject an otherwise valid client.
    apiKey = hostClient === undefined ? options.apiKey ?? process.env[keyVariable[provider]] : undefined;
    // A blank SDK key is refused on either provider: the SDK would send it as an empty bearer token. The provider-specific lookup also
    // keeps an OpenRouter request from falling back to TYPESAFE_API_KEY, and lets diagnostics redact whichever runner key is in use.
    if (hostClient === undefined && (apiKey !== undefined || provider === "openrouter") && (typeof apiKey !== "string" || apiKey.trim().length === 0)) throw new Error("no key");
    client = hostClient ?? new TypeSafeClient({
      apiKey, baseURL: options.baseURL ?? (provider === "openrouter" ? OPENROUTER_BASE_URL : undefined),
      // A host's fetch is used as given. Without one, a request that carries the key never follows a redirect.
      fetch: options.fetch ?? ((input, init) => fetch(input, { ...init, redirect: "error" })),
      defaultModel: model, retry: { maxRetries: 0 }, timeout: timeoutMs ?? undefined, logLevel: "off",
      // Bodies go as they always have: uncompressed JSON, which a host's own fetch, a gateway and OpenRouter all read.
      compression: false,
    });
  } catch {
    throw new JevError("configuration", `Could not configure Jev. Supply apiKey or set ${keyVariable[provider]}, and check transport options.`);
  }
  const runnerSignal = options.signal;

  return async params => {
    const deadline = new AbortController();
    const signals = [deadline.signal, runnerSignal, params.signal].filter((s): s is AbortSignal => !!s);
    const signal = AbortSignal.any(signals);
    let attempt = 0;
    const abortError = () => (runnerSignal?.aborted || params.signal?.aborted)
      ? new JevError("aborted", "Jev request was cancelled.", attempt)
      : new JevError("timeout", "Jev request exceeded its total deadline.", attempt);
    if (signal.aborted) throw abortError();
    const timer = timeoutMs === null ? undefined : setTimeout(() => deadline.abort(), timeoutMs);
    const started = Date.now();
    // The state as sent and the values cut, when the request was cut to fit Jev's context: its result, or its error, says so.
    let sent: DecisionStateSent | undefined;
    try {
      const prepared = prepareRequest(params, model, maxStateBytes, provider, longContext);
      const { request, body, headers } = prepared;
      sent = prepared.sent;
      // The first attempt that failed in a way the server may have billed (a lost answer, a 408, a 5xx). A later 429 does not make the call free: the give-up reports this one.
      let billable: { status?: number; provider?: JevProviderDiagnostic } | undefined;
      for (attempt = 1; ; attempt++) {
        if (signal.aborted) throw abortError();
        let result: unknown;
        try {
          result = await abortable(client.systemOne(request, {
            signal, ...(timeoutMs === null ? {} : { timeout: Math.max(1, timeoutMs - (Date.now() - started)) }), retry: { maxRetries: 0 }, ...(headers ? { headers } : {}),
          }), signal, abortError);
        } catch (error) {
          // Each attempt's timeout is the call's remaining budget, so the client's timer and the deadline end together: whichever fires first,
          // the deadline ended the call. A timed-out request may have been billed, and its code is what says so.
          if (signal.aborted || (timeoutMs !== null && error instanceof APITimeoutError)) throw abortError();
          const status = error instanceof APIError ? error.status : undefined;
          const provider = error instanceof APIError ? providerDiagnostic(error, apiKey) : undefined;
          const directErrorType = error instanceof APIError ? directProviderErrorType(error, apiKey) : undefined;
          const before = error instanceof APIConnectionError && neverSent(error);
          // A request that was sent may have been answered and billed: unless the host asked for retries after sending, it is not sent again.
          if (!retryAfterSend && (status === 408 || (status !== undefined && status >= 500 && status <= 599) || (error instanceof APIConnectionError && !before))) {
            const safeStatus = status !== undefined && Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
            const capacity = directErrorType === "max_tokens_exceeded";
            const what = safeStatus === undefined ? "Jev's connection was lost" : `Jev returned HTTP ${safeStatus}`;
            // Only the structured reason is named, as on any HTTP failure; the provider's body text never reaches the message.
            throw new JevError("outcome_unknown", capacity
              ? `${what}: the request exceeds the model's token budget (max_tokens_exceeded). Send fewer or shorter items per request. It was sent once and is not sent again.`
              : `${what} after the request was sent; it may have been answered, and is not sent again.`, attempt, safeStatus, undefined,
              capacity ? { reason: "max_tokens_exceeded" } : undefined, provider);
          }
          const toldWhen = status === 429 && error instanceof APIError && retryAfterMs(error.headers) !== undefined;
          const retryable = retryAfterSend
            ? status === 408 || status === 429 || (status !== undefined && status >= 500 && status <= 599) || error instanceof APIConnectionError
            : before || toldWhen;
          // A request that never reached Jev was not billed, and a 429 was refused unanswered: neither is the billable attempt.
          if (retryable && status !== 429 && !before && billable === undefined) billable = { ...(status === undefined ? {} : { status }), ...(provider ? { provider } : {}) };
          if (retryable && attempt < maxAttempts) {
            const backoff = Math.min(retryMaxMs, retryBaseMs * 2 ** (attempt - 1));
            const asked = error instanceof APIError && (status === 429 || status === 503) ? retryAfterMs(error.headers) : undefined;
            const delay = asked === undefined ? backoff : Math.max(asked, backoff);
            // A server's Retry-After wait is kept in full or the loop gives up now: a wait that would not end before the deadline (or within the longest
            // timer, when there is none) is never started, since the retry after it would have no time left to answer (a request that times out has a
            // cost no one knows). A backoff wait is not checked here: the deadline ends it.
            const left = timeoutMs === null ? MAX_TIMER_MS : timeoutMs - (Date.now() - started);
            if (asked === undefined || delay < left) {
              await wait(delay, signal, abortError);
              continue;
            }
          }
          // HTTP 429 means every attempt was refused unanswered; after one that may have been billed, the give-up names that one instead.
          if (status === 429 && billable) throw billable.status === undefined
            ? new JevError("connection", "Jev transport failed.", attempt)
            : new JevError("http", `Jev returned HTTP ${billable.status}.`, attempt, billable.status, undefined, undefined, billable.provider);
          // A server that holds its OpenRouter requests to some hosts, with none left for this model, says so in this header.
          const noHost = error instanceof APIError ? error.headers?.get("x-agentrun-no-host") : null;
          if (noHost) throw new JevError("http", noHost, attempt, status);
          if (status !== undefined) {
            const safeStatus = Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
            const capacity = directErrorType === "max_tokens_exceeded";
            // Only the structured reason is named; the provider's body text never reaches the message.
            const returned = safeStatus === undefined ? "Jev returned an HTTP failure" : `Jev returned HTTP ${safeStatus}`;
            throw new JevError("http", capacity
              ? `${returned}: the request exceeds the model's token budget (max_tokens_exceeded). Send fewer or shorter items per request.`
              : `${returned}.`, attempt, safeStatus, undefined, capacity ? { reason: "max_tokens_exceeded" } : undefined, provider);
          }
          if (error instanceof APIConnectionError) throw new JevError("connection", "Jev transport failed.", attempt);
          throw new JevError("invalid_request", "Jev could not process the request. Check question and transport configuration.", attempt);
        }
        const answered = readResponse(result, request.questions as typeof params.questions, body, pricing, attempt);
        return sent ? { ...answered, state_sent: sent } : answered;
      }
    } catch (error) {
      if (sent && error instanceof JevError) error.stateSent = sent;
      throw error;
    } finally {
      clearTimeout(timer);
    }
  };
}

/** Jev as a DecisionProvider: `createJevRunner(options)` behind the DSL's provider seam, for a host that runs every
 *  decision model through `judgeFromProvider`. A paid request is never sent twice: only a 429 with Retry-After or a
 *  connect error before sending is sent again (up to `maxAttempts`, default 3), and a 408, a 5xx or a connection lost
 *  after sending is `outcome_unknown`, at an unknown cost, and so is the cost of an `invalid_response` (a 200 that breaks
 *  the response rules was still answered); so is a deadline that ends the request in flight (the host's, or the runner's
 *  own `timeoutMs`). Only the host's own cancel is `aborted`. On TypeSafe's route it takes image input: a request's images
 *  go as Jev assets under their tokens, with the `TypeSafe-Danger-Zone-Images` header. Its other errors become
 *  DecisionProviderErrors with the same message. A cost the response reports is booked "reported"; else the counted
 *  tokens are priced at `pricing`, by default TypeSafe's published price on the TypeSafe route (none on OpenRouter's),
 *  and booked "estimate"; else the cost is unknown (null, never 0). */
export function jevProvider(options: JevOptions = {}): DecisionProvider {
  const provider = options.provider ?? "typesafe";
  if (options.pricing) requireConfig([options.pricing.inputUsdPerMillionTokens, options.pricing.outputUsdPerMillionTokens].every(n => Number.isFinite(n) && n >= 0), "Configured token prices must be finite nonnegative numbers.");
  const pricing = options.pricing ?? (provider === "typesafe" ? JEV_PUBLISHED_PRICING : undefined);
  // Priced here rather than by the runner, so a cost the response reports keeps its own basis.
  const judge = createJevRunner({ ...options, pricing: undefined, retryAfterSend: false });
  const capabilities: DecisionProvider["capabilities"] = {
    // No box question: no workflow node asks one. Images only on TypeSafe's own API, the one route verified for them.
    types: ["noul", "choice", "score"], inputs: provider === "typesafe" ? ["text", "json", "image"] : ["text", "json"], evidence: "none", probability: "model", grounding: false,
    replay: "never", maxQuestions: null, maxStateBytes: options.maxStateBytes ?? null,
  };
  return {
    id: "jev", needs: [keyVariable[provider] ?? keyVariable.typesafe], capabilities,
    async decide(request, ctx) {
      checkCapabilities(capabilities, request);
      const deadline = ctx.deadlineMs === null ? undefined : AbortSignal.timeout(ctx.deadlineMs);
      const signal = deadline ? AbortSignal.any([ctx.signal, deadline]) : ctx.signal;
      try {
        const { images, ...asked } = request;
        const assets = images && Object.keys(images).length
          ? Object.fromEntries(Object.entries(images).map(([token, image]) => [token, { bytes: image.bytes, mime: image.mime as JevImage["mime"] }])) : undefined;
        const result = await judge({ ...asked, signal, decisionId: ctx.decisionId, ...(assets ? { assets } : {}) });
        const reported = typeof result.cost_usd === "number" ? result.cost_usd : null;
        const estimate = reported === null && pricing && result.usage
          ? (result.usage.input_tokens * pricing.inputUsdPerMillionTokens + result.usage.output_tokens * pricing.outputUsdPerMillionTokens) / 1_000_000 : null;
        return {
          answers: result.answers, evidence: [], model: result.model ?? null, usage: result.usage ?? null, cost_usd: reported ?? estimate,
          cost_basis: reported !== null ? "reported" : estimate !== null ? "estimate" : "unknown", provider_request_id: null,
          ...(result.state_sent ? { state_sent: result.state_sent } : {}),
        };
      } catch (error) {
        if (!(error instanceof JevError)) throw new DecisionProviderError("http", "Jev request failed.");
        const timedOut = Boolean(deadline?.aborted) && !ctx.signal.aborted;
        const code = jevErrorCode(error, timedOut, ctx.signal.aborted);
        throw new DecisionProviderError(code, error.message, { ...(error.status !== undefined ? { status: error.status } : {}), attempts: error.attempts, ...(code === "outcome_unknown" || code === "invalid_response" ? { costUsd: null, costBasis: "unknown" as const } : {}),
          ...(error.stateSent ? { stateSent: error.stateSent } : {}), cause: error });
      }
    },
  };
}

function jevErrorCode(error: JevError, timedOut: boolean, cancelled: boolean): DecisionProviderErrorCode {
  // The one request is in flight when a deadline ends it (the host's, or the runner's own timeout): it may have been answered.
  if (error.code === "aborted") return timedOut ? "outcome_unknown" : "aborted";
  if (error.code === "timeout") return cancelled ? "aborted" : "outcome_unknown";
  // The runner gives up as `connection` only on a request that never reached Jev; one lost after sending is outcome_unknown.
  if (error.code === "connection") return "connection";
  if (error.code !== "http") return error.code;
  if (error.status === 408 || (error.status !== undefined && error.status >= 500)) return "outcome_unknown";
  if (error.status === 401 || error.status === 403) return "auth";
  if (error.status === 402) return "payment_required";
  if (error.status === 429) return "rate_limited";
  if (error.status === 400 || error.status === 422) return "invalid_request";
  return "http";
}
