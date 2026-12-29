// A media program runs from the top to its next unanswered call. A pass has no effects. Only after
// the VM is gone does the caller get the next intent to authorize and journal under (run, index).
import { createHash } from "node:crypto";
import { renderDeclarations } from "@earendil-works/pi-codemode";
import type { HostTool, JsonValue, NestedCalls } from "@parcha/agentrun-kernel";
import { Type, type Static, type TProperties } from "typebox";
import { Compile } from "typebox/compile";

import { canonicalArgs } from "../approval-card.js";
import { runPython } from "./codemode-python.js";
import { runScript } from "./meta-tools.js";
import { MEDIA_MAX_CALLS, MediaProblem } from "./media-failure.js";
import { scriptJailOf, type ScriptLanguage } from "./script-jail.js";

export const MEDIA_BINDING_VERSION = 1;
const PASS_MS = 10_000;
const CODE_BYTES = 64 * 1024;
const VALUE_BYTES = 256 * 1024;
const binding = { name: "media", owner: "media", members: "calls", jsonResult: true as const };
// The words both runtimes throw at a second media call made while one is pending. Only the script's own error is
// compared with them; neither the error nor anything else of the script's reaches the run's words.
const SEQUENTIAL = "Await each media call sequentially.";

const object = <P extends TProperties>(properties: P) => Type.Object(properties, { additionalProperties: false });
const word = Type.String({ minLength: 1, maxLength: 1024, pattern: "\\S" });
const path = Type.String({ minLength: 1, maxLength: 1024, pattern: "^(?![a-zA-Z]:)(?!.*(?:^|/)\\.{1,2}(?:/|$))[^/\\\\\\x00-\\x1f]+(?:/[^/\\\\\\x00-\\x1f]+)*$" });
const fields = Type.Unsafe<Record<string, JsonValue>>({ type: "object", additionalProperties: true });
const bytes = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const asset = object({ ref: word, mime: word, bytes });
const source = Type.Union([
  object({ attachment_id: word }),
  object({ file_id: word }),
  object({ context_path: path }),
  object({ disk_path: path }),
  object({ run_id: word, path }),
  Type.String({ pattern: "^https://", maxLength: 8192 }),
]);
const model = object({
  id: word, name: word, category: word, description: Type.Optional(Type.String()),
  retires_at: Type.Optional(word), replacement: Type.Optional(word), note: Type.Optional(Type.String()),
  input_schema: Type.Optional(fields), output_schema: Type.Optional(fields),
});
const page = object({
  models: Type.Array(model), loading: Type.Boolean(), next_cursor: Type.Optional(word), note: Type.Optional(Type.String()),
});
const paging = { category: Type.Optional(word), cursor: Type.Optional(word) };

// Both runtimes, the help text and the checks on each side of the journal use this table.
const calls = {
  list: {
    description: "List a page of supported media models.",
    inputSchema: object(paging), outputSchema: page,
  },
  search: {
    description: "Search by q for a page, or look up id for one model with its schemas.",
    inputSchema: Type.Union([object({ q: word, ...paging }), object({ id: word })]),
    outputSchema: Type.Union([page, model]),
  },
  upload: {
    description: "Stage a file reference or a public HTTPS URL. Selected files go to fal.",
    inputSchema: source, outputSchema: asset,
  },
  run: {
    description: "Run an endpoint and await its result before another call. Use file references or assets in media fields. A call the host or fal refuses (its input, its model, its arguments) ends the run there: a try/catch cannot continue past it.",
    inputSchema: object({ model: word, input: fields }),
    outputSchema: object({ files: Type.Array(asset), data: Type.Unsafe<JsonValue>({}) }),
  },
  save: {
    description: "Save an asset to a new filename or a path under media/, such as media/clips/output.mp4.",
    inputSchema: object({ file: asset, path }),
    outputSchema: object({ run_id: word, path, mime: word, bytes }),
  },
};

export type MediaKind = keyof typeof calls;
export type MediaAsset = Static<typeof asset>;
export type MediaSource = Static<typeof source>;
export type MediaProgram = { code: string; language?: ScriptLanguage };
export type MediaCall = { index: number; digest: string } & {
  [K in MediaKind]: { kind: K; args: Static<(typeof calls)[K]["inputSchema"]> };
}[MediaKind];
export type MediaRecord = { index: number; kind: MediaKind; digest: string; result: JsonValue };
export type MediaStep = { status: "pending"; call: MediaCall } | { status: "complete"; value: JsonValue };

const kinds = Object.keys(calls) as MediaKind[];
const checks = new Map(kinds.map((kind) => [kind, {
  args: Compile(calls[kind].inputSchema), result: Compile(calls[kind].outputSchema),
}]));
const tools: HostTool[] = kinds.map((name) => ({
  name, description: calls[name].description, inputSchema: { ...calls[name].inputSchema }, replay: "never",
  async call() { throw new Error("Media calls require the run journal."); },
}));

export function mediaDeclarations(): string {
  return renderDeclarations({ globals: kinds.flatMap((kind) => {
    const call = calls[kind];
    const signature = (input: object, output: object) => ({
      name: `media.${kind}`, description: call.description, inputSchema: { ...input }, outputSchema: { ...output }, execute: () => undefined,
    });
    // Correlate the search overloads so a caller of search({id}) can read .id directly.
    if (kind !== "search") return [signature(call.inputSchema, call.outputSchema)];
    return calls.search.inputSchema.anyOf.map((input, i) => signature(input, calls.search.outputSchema.anyOf[i]));
  }) });
}

// The script runtimes send one object per call. An envelope preserves a URL string and distinguishes
// a malformed argument from an empty list query. A second call made before the first resolves gets
// no second dispatch. The parent independently admits at most one pending intent on each pass.
function javascript(code: string): string {
  return `
    let busy = false;
    const invoke = async (fn, args) => {
      if (busy) throw new Error(${JSON.stringify(SEQUENTIAL)});
      busy = true;
      try { return await fn({args}); } finally { busy = false; }
    };
    return await (async (media, tools) => {
      ${code}
    })(Object.freeze({${kinds.map((name) => `${name}: (args${name === "list" ? " = {}" : ""}) => invoke(media.${name}, args)`).join(",")}}));
  `;
}

function python(code: string): string {
  return `class _Media:
    def __init__(self, host):
        self.host = host
        self.busy = False
    async def _answer(self, future):
        value = await future
        self.busy = False
        return value
    def _call(self, fn, args, keywords):
        if self.busy:
            raise ValueError(${JSON.stringify(SEQUENTIAL)})
        if args is not None and keywords:
            raise TypeError("Pass one argument or keyword arguments.")
        self.busy = True
        return self._answer(fn({"args": args if args is not None else keywords}))
${kinds.map((name) => `    def ${name}(self, args=None, **keywords):
        return self._call(self.host.${name}, args, keywords)`).join("\n")}
media = _Media(media)
${code}`;
}

// Bound nesting before canonicalization. Reject non-JSON numbers, which otherwise hash as null.
// Model-specific file slots, public fetch checks and ownership are checked by the host at dispatch.
// A call's arguments are the caller's input: each refusal of them is a MediaProblem, named by its kind alone.
function bounded(value: unknown, argument = false): void {
  const refuse = (words: string) => argument ? new MediaProblem({ kind: "arguments" }) : new Error(words);
  function visit(item: unknown, depth: number): void {
    if (depth > 32) throw refuse("Media value exceeds the nesting limit.");
    if (item === null || typeof item === "boolean" || (typeof item === "number" && Number.isFinite(item))) return;
    if (typeof item === "string") {
      if (argument && /^\s*data:/i.test(item)) throw new MediaProblem({ kind: "inline_data" });
      return;
    }
    if (typeof item !== "object") throw refuse("Expected a JSON media value.");
    for (const child of Object.values(item)) visit(child, depth + 1);
  }
  visit(value, 0);
  if (Buffer.byteLength(JSON.stringify(value)) > VALUE_BYTES) throw refuse("Media value exceeds the byte limit.");
}

function callOf(index: number, kind: MediaKind, args: unknown): MediaCall {
  // Every earlier call was answered: a call is asked for only once the ones before it are recorded.
  if (index > MEDIA_MAX_CALLS) throw new MediaProblem({ kind: "call_limit", limit: MEDIA_MAX_CALLS, finished: index - 1 });
  bounded(args, true);
  // An upload's one argument is its file, so a wrong one is told as a file.
  const invalid = () => new MediaProblem(kind === "upload" ? { kind: "input_file", why: "upload_form" } : { kind: "arguments" });
  if (!checks.get(kind)?.args.Check(args)) throw invalid();
  if (kind === "upload" && typeof args === "string") {
    const url = URL.parse(args);
    if (!url || url.username || url.password) throw invalid();
  }
  const digest = createHash("sha256").update(canonicalArgs(args)).digest("hex");
  return { index, kind, args, digest } as MediaCall;
}

function matchesResult(call: MediaCall, result: JsonValue): boolean {
  bounded(result);
  if (!checks.get(call.kind)!.result.Check(result)) return false;
  if (call.kind !== "search") return true;
  return "id" in call.args ? "id" in result && result.id === call.args.id : "models" in result;
}

/** Whether the script's own error is the binding's refusal of a second pending call: JavaScript's Error, or the last line
 *  of Python's traceback. */
function sequential(error: { readonly name?: string; readonly message: string }, language: ScriptLanguage): boolean {
  if (language === "python") return error.message.trimEnd().split("\n").at(-1)?.trim() === `ValueError: ${SEQUENTIAL}`;
  return (error.name ?? "Error") === "Error" && error.message === SEQUENTIAL;
}

/** Run one bounded pass with the same program, language and binding version as at admission.
 *  Pass the complete ordered prefix of successful answers only. The host owns any outstanding
 *  intent, its recovery, and cumulative deadlines. A pending call alone never authorizes a retry. */
export async function runMediaProgram(program: MediaProgram, records: readonly MediaRecord[], signal: AbortSignal, ms = PASS_MS): Promise<MediaStep> {
  signal.throwIfAborted();
  const { code, language = "javascript" } = program;
  if (typeof code !== "string" || !code.trim() || Buffer.byteLength(code) > CODE_BYTES) throw new Error("Expected a nonempty media program up to 64 KiB.");
  if (language !== "javascript" && language !== "python") throw new Error("Unsupported media program language.");
  if (!Number.isSafeInteger(ms) || ms < 1) throw new Error("Media program time exhausted.");
  if (records.length > MEDIA_MAX_CALLS) throw new MediaProblem({ kind: "call_limit", limit: MEDIA_MAX_CALLS, finished: records.length });
  if (scriptJailOf().mode !== "required") throw new MediaProblem({ kind: "jail" });
  const budget = Math.min(PASS_MS, ms);
  // The script's own error, told only when its code threw or failed to parse (ScriptErrorSink): a runner, jail or time
  // fault never sets it, and stays the runner's failure.
  let threw: { readonly name?: string; readonly message: string } | undefined;
  const options = { binding, ms: budget, until: Date.now() + budget, onScriptError: (error: { readonly name?: string; readonly message: string }) => { threw = error; } };
  let index = 0;
  let pending: MediaCall | undefined;
  const park = new Error("Waiting for a media call.");
  const nested: NestedCalls = {
    // scriptStart asks once per pass. No wall clock, fresh seed or per-VM nonce influences the script.
    async memo(_key, initial) {
      const value = typeof initial === "function" ? await initial() : initial;
      return Object.assign({}, value, { startedAt: 1, seed: 1 });
    },
    async call(name, envelope) {
      signal.throwIfAborted();
      const call = callOf(++index, name as MediaKind, envelope.args);
      if (index > records.length) {
        pending = call;
        throw park;
      }
      const record = records[index - 1];
      if (!record || record.index !== index || record.kind !== call.kind || record.digest !== call.digest) {
        throw new Error(`Media replay mismatch at call ${index}.`);
      }
      if (!matchesResult(call, record.result)) throw new Error(`Invalid media result at call ${index}.`);
      return { text: "", structured: record.result, fresh: false };
    },
  };
  try {
    const run = () => language === "python"
      ? runPython(python(code), tools, nested, signal, options)
      : runScript(javascript(code), tools, nested, signal, options);
    let answer = await run();
    // Its sandbox did not start, so nothing of the script ran: started once more, within the same pass's time.
    if (answer.jailUnavailable && Date.now() < options.until) answer = await run();
    signal.throwIfAborted();
    // Script output, traceback and child diagnostics may include caller data. Do not send them to the journal.
    if (answer.jailUnavailable) throw new MediaProblem({ kind: "jail" });
    if (answer.isError && threw) throw new MediaProblem({ kind: sequential(threw, language) ? "sequential" : "program" });
    if (answer.isError) throw new Error("Media program failed. Check the script, sequential awaits and runner availability.");
    if (index !== records.length) throw new Error("Media replay mismatch. The script ended before the recorded calls.");
    const value = answer.structured ?? null;
    bounded(value);
    return { status: "complete", value };
  } catch (error) {
    signal.throwIfAborted();
    if (error === park && pending) return { status: "pending", call: pending };
    throw error;
  }
}
