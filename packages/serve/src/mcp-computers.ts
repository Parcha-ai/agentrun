// The MCP endpoint's computer tools (mcp.ts): a coding agent with only this server's MCP endpoint added gets a computer
// from the best provider here, uses it and lets it go. Each tool is one of the held computers' routes
// (computers-held.ts), called in process with the caller's token as every MCP tool's are, so it ranks, starts, falls
// back and lets go exactly as GET /v2/computers/providers, POST /v2/computers/held and the rest do, and a route's
// refusal is the tool's error. What is the tool's own is how an answer reads in a client's context: computers_call's
// screen shot as an image (read whole), its output as text where it is UTF-8, and a long answer cut at MAX_TEXT.
//
// Always listed (mcp.ts mcpEndpoint): tools/list is built once and clients keep it, so one who saves a provider's keys
// after adding this server still sees them. Any holder of a token gets a computer on the providers whose keys this server
// has; with none ready, computers_providers says why for each and computers_start is refused computer_unavailable with
// what it skipped. A server whose token holders must not spend those accounts saves no provider keys.
import { ISOLATION_NEEDS } from "@parcha/agentrun-computer";
import { CALL_GRACE_MS, CALL_MAX_MS } from "./computer-channel.js";
import { HELD_KINDS, HOLD_MAX_MINUTES, HOLD_MINUTES } from "./computer-held.js";
import { MAX_AGE_DAYS, MAX_KEY, MAX_TRIES, PREFERS, RELEASE_MS, START_MS } from "./computers-held.js";
import { ArgumentError, type Call, type Context, id, json, MAX_TEXT, ownResult, pick, READ, resultOf, routed, RUN_ID, text, type Tool } from "./mcp-tool.js";
import { isObject, type Json } from "./validate.js";

/** An exec.run's timeoutMs when its call names none (the computer refuses an exec.run without one), and the longest one
 *  whose answer comes back: the longest call less the time its answer is given on top (callBudgetMs). */
export const EXEC_MS = 120_000;
export const EXEC_MAX_MS = CALL_MAX_MS - CALL_GRACE_MS;

export const COMPUTER_INSTRUCTIONS =
  "For a computer of your own (a sandbox, a desktop or a phone): computers_providers says which providers can give one here, best first; computers_start gets one and waits until it is up; computers_call sends it protocol calls (exec.run, files.*, screen.shot, input.*); computers_release lets it go. Release every computer you start once you are done: it is billed while it is held. computers_list shows the ones still held.";

const KIND = { type: "string", enum: [...HELD_KINDS], description: "sandbox (a Linux machine with a shell and files), desktop (a screen, a pointer and keys) or phone." };
const PREFER = { type: "string", enum: [...PREFERS], description: "fast (default): least boot time, then least round trip. cheap: least price an hour, then least boot time." };
const REGION = { type: "string", description: "Optional: where you are, as the table names places (us, render): numbers measured from there rank first." };
const GPU = {
  type: "object", required: ["type", "count"], additionalProperties: false,
  properties: { type: { type: "string", description: "A GPU type by the vendor's own name, as computers_providers lists each pick's gpu.types: \"H100\", \"A100-80GB\"." }, count: { type: "integer", minimum: 1, description: "How many, at most the pick's gpu.max." } },
  description: "Optional, a sandbox's alone: the GPUs it needs. Only providers that declare that type and count are picked.",
};
const IMAGE = { type: "string", description: "Optional: the image the computer starts from, by the name its provider offers it under for the kind (computers_providers lists each pick's images). Absent: the kind's default. Only providers that offer it are picked." };
const ISOLATION = { type: "string", enum: [...ISOLATION_NEEDS], description: "Optional: the least isolation the computer may have. container < gvisor < microvm = vm < machine: a container shares its host's kernel; gVisor runs a kernel of its own in user space; a microVM and a VM each run a guest kernel behind a hypervisor (one level); a machine is hardware of its own. Only providers isolated at that level or above are picked." };
const NEEDS = { gpu: GPU, image: IMAGE, isolation: ISOLATION };

/** A tool's gpu argument as the routes take it: {type, count} as given (the route checks their values); anything else is
 *  refused on `gpu`, the tool's own name for it. */
function gpuOf(args: Json): Json | undefined {
  const gpu = args.gpu;
  if (gpu === undefined) return undefined;
  if (!isObject(gpu) || !Object.keys(gpu).every((key) => key === "type" || key === "count")) throw new ArgumentError("gpu", "wrong_type", "gpu is {type, count}: a GPU type a provider declares (computers_providers lists them) and how many, 1 or more");
  return gpu;
}

/** A tool that is one route whose fields have other names than its arguments (`names`: the route's field, the
 *  argument's): its answer is the tool's, an input_invalid refusal's fields named as the tool's arguments are. */
const routedAs = (build: (args: Json) => Call, names: Readonly<Record<string, string>>) => async (args: Json, context: Context): Promise<Json> => {
  const answer = await context.call(build(args));
  if (answer.status !== 422 || answer.tooBig) return resultOf(answer);
  const body = json(answer);
  const error = body.error;
  if (!isObject(error) || !Array.isArray(error.fields)) return resultOf(answer);
  const fields = error.fields.map((one) => (isObject(one) && typeof one.field === "string" && names[one.field] !== undefined ? { ...one, field: names[one.field]! } : one));
  return ownResult({ ...body, error: { ...error, fields } }, true);
};
/** The query parameters of GET /computers/providers that are a tool argument of another name. */
const PROVIDERS_NAMES = { gpu_type: "gpu", gpu_count: "gpu" };
/** The body fields of POST /computers/held that are a tool argument of another name. */
const START_NAMES = { hold_minutes: "minutes", "needs.gpu": "gpu", "needs.image": "image", "needs.isolation": "isolation" };

/** GET /computers/providers for a tool's arguments: its needs as the query's parameters. */
export function providersCall(args: Json): Call {
  const gpu = gpuOf(args);
  return { method: "GET", path: "/computers/providers", query: { ...pick(args, ["kind", "prefer", "region", "image", "isolation"]), ...(gpu ? { gpu_type: gpu.type ?? "", gpu_count: gpu.count ?? "" } : {}) } };
}

/** POST /computers/held for a tool's arguments: its needs under `needs`, its minutes as `hold_minutes`, its
 *  idempotency_key as the Idempotency-Key. It waits until the computer is up. */
export function startCall(args: Json): Call {
  const gpu = gpuOf(args);
  const needs = { ...(gpu ? { gpu } : {}), ...pick(args, ["image", "isolation"]) };
  const key = args.idempotency_key;
  if (key !== undefined && !(typeof key === "string" && key !== "" && key.length <= MAX_KEY)) throw new ArgumentError("idempotency_key", "wrong_type", `idempotency_key is 1 to ${MAX_KEY} characters`);
  return {
    method: "POST", path: "/computers/held",
    body: { ...pick(args, ["kind", "provider", "prefer", "region", "max_cost_usd"]), ...(Object.keys(needs).length ? { needs } : {}), ...(args.minutes === undefined ? {} : { hold_minutes: args.minutes }) },
    ...(key === undefined ? {} : { headers: { "idempotency-key": key } }),
  };
}

/** Base64 fields of a call's answer as text, where every one of them is UTF-8: exec.run's stdout and stderr, a read's
 *  data. `encoding` says which they are. */
function decoded(value: Json): Json {
  const fields = ["stdout", "stderr", "data"].filter((key) => typeof value[key] === "string");
  if (fields.length === 0) return value;
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  try {
    return { ...value, ...Object.fromEntries(fields.map((key) => [key, utf8.decode(Buffer.from(value[key] as string, "base64"))])), encoding: "utf8" };
  } catch {
    return { ...value, encoding: "base64" };
  }
}

/** Canonical base64: whole groups of four, padding only at the end. */
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** An error result of the tool's own, in the routes' envelope. */
const refusal = (context: Context, code: string, message: string, details?: Json): Json => ownResult({ error: { code, message, ...(details ? { details } : {}), request_id: context.requestId } }, true);

/** A computer call's answer as a tool's result: a screen shot as an image, output as text where it is UTF-8, and the
 *  text cut at MAX_TEXT, saying so. */
function callResult(method: string, body: Json): Json {
  const refused = body.ok === false;
  const value = isObject(body.value) ? body.value : undefined;
  // A shot whose PNG is whole (eof): in its first answer, or made whole by wholeShot.
  if (!refused && value && method === "screen.shot" && typeof value.data === "string" && value.eof === true) {
    // An image block whose data is not the PNG would make the client throw the whole result away: one that is not
    // canonical base64 of size bytes (a redaction's words in its place, say) is refused in words instead.
    const bytes = BASE64.test(value.data) ? Buffer.from(value.data, "base64") : undefined;
    if (!bytes || (typeof value.size === "number" && bytes.length !== value.size)) {
      return ownResult({ ok: false, error: { code: "screen_unreadable", message: `the screen shot's data is not the ${String(value.size)}-byte PNG it says it is (${value.data.length} characters${bytes ? `, ${bytes.length} bytes` : ", not base64"}): ask for a region (screen.shot {region: [x, y, w, h]})` } }, true);
    }
    const shown = { ...body, value: { ...value, data: `(${value.data.length} base64 characters: the image above)` } };
    return { content: [{ type: "image", data: value.data, mimeType: "image/png" }, { type: "text", text: JSON.stringify(shown) }], structuredContent: shown };
  }
  const answer = value && ["exec.run", "files.read", "process.read"].includes(method) ? { ...body, value: decoded(value) } : body;
  const whole = JSON.stringify(answer);
  if (Buffer.byteLength(whole) <= MAX_TEXT) return ownResult(answer, refused);
  const cut = Buffer.from(whole).subarray(0, MAX_TEXT).toString("utf8");
  return { content: [{ type: "text", text: `${cut}\n\n[cut at ${MAX_TEXT >> 10} KiB of ${Buffer.byteLength(whole)} bytes: write long output to a file and read it in parts (files.read with offset and length), or run it with process.start and read it with process.read]` }], ...(refused ? { isError: true } : {}) };
}

/** The largest screen shot computers_call answers as an image, in PNG bytes (its base64 fits the endpoint's answer). */
export const MAX_SHOT_BYTES = 3 << 20;

/** POST /computers/held/{id}/call with `body`. */
const callOf = (runId: string, body: Json): Call => ({ method: "POST", path: `/computers/held/${id(runId)}/call`, body });

/** A screen shot bigger than its first answer, made whole: the rest read with screen.read by its id from where the bytes
 *  so far end, until eof; then answered as callResult answers a whole one. One over MAX_SHOT_BYTES is refused in words. */
async function wholeShot(context: Context, runId: string, body: Json): Promise<Json> {
  const value = body.value as Json;
  const size = Number(value.size);
  if (!(Number.isSafeInteger(size) && size > 0) || typeof value.data !== "string" || typeof value.id !== "string") return callResult("screen.shot", body);
  if (size > MAX_SHOT_BYTES) return refusal(context, "screen_too_big", `the screen shot is ${size} bytes, over the ${MAX_SHOT_BYTES >> 20} MiB an answer here carries: ask for part of the screen (screen.shot {region: [x, y, w, h]})`, { size, width: value.width ?? null, height: value.height ?? null });
  const parts = [Buffer.from(value.data, "base64")];
  let have = parts[0].length;
  for (let eof = false; !eof; ) {
    if (have >= size) break;
    const answer = await context.call(callOf(runId, { method: "screen.read", params: { id: value.id, offset: have } }));
    if (answer.status >= 400 || answer.tooBig) return resultOf(answer);
    const read = json(answer);
    if (read.ok === false || !isObject(read.value) || typeof read.value.data !== "string") return ownResult(read, true);
    const part = Buffer.from(read.value.data, "base64");
    if (part.length === 0 && read.value.eof !== true) return refusal(context, "screen_read_stalled", `screen.read answered no bytes at offset ${have} of ${size}`);
    parts.push(part);
    have += part.length;
    eof = read.value.eof === true;
  }
  if (have !== size) return refusal(context, "screen_read_short", `the screen shot read ${have} bytes of the ${size} it said it has`);
  return callResult("screen.shot", { ...body, value: { ...value, data: Buffer.concat(parts).toString("base64"), eof: true } });
}

/** The computer tools, each over its held computers' route. */
export function computerTools(): Tool[] {
  return [
    {
      name: "computers_providers", title: "Rank computer providers", annotations: READ,
      description: `Which providers can give a computer of kind here, best first, and why each other one can't (GET /v2/computers/providers, ranked by measured boot time, round trip and price). A provider can when its keys (and its daemon or program) are here: the computer mounts nothing of this server, so a vendor's sandbox can on any server. With gpu, image or isolation, only the providers that give them are picks; each other one is skipped saying why ("this provider offers no GPU", its GPU types, its isolation). Each pick has its numbers (boot_ms, rtt_ms, usd_per_hour), where and when they were measured (measured_from, measured_at), how many days ago that was on this server's clock (age_days: shown only, it never reorders or removes a pick) and its last conformance pass (conformance_passed_at); unmeasured: true is a provider with no measurement, ranked after every measured one that passed. A provider measured with no conformance pass on record is offered last, demoted saying why (demoted); one whose last pass is more than ${MAX_AGE_DAYS} days before the table's newest measurement is skipped. And what it offers: isolation (container, gvisor, microvm, vm or machine; a GPU computer's where gpu is asked), gpu ({types, max}, the types by the vendor's own names, and images where a GPU computer starts from those alone; null for none) and images (the names image takes; empty: the kind's default alone). With kind, the answer is {kind, picks, skipped}; without it, {kinds: [...]}, one for each of ${HELD_KINDS.join(", ")}.`,
      inputSchema: { type: "object", properties: { kind: KIND, prefer: PREFER, region: REGION, ...NEEDS } },
      run: routedAs(providersCall, PROVIDERS_NAMES),
    },
    {
      name: "computers_start", title: "Start a computer", annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      description: `Gets a computer of kind and waits until it is up (up to ${START_MS / 1000} s a provider), then answers its id, for computers_call and computers_release, and what it got as its run reads it (image, gpu: null for the kind's default image, for no GPU) (POST /v2/computers/held). Say what it needs, not which vendor: gpu, image and isolation pick only among the providers that give them. provider "auto" (default) takes computers_providers' picks in order: when one can't start a computer (at capacity, or its start fails), its run is let go and the next is tried, up to ${MAX_TRIES}; tried says what came of each. A named provider is tried alone, and refused in words when it can't give what is needed. idempotency_key: a retry with the same key (and the same arguments) answers the computer the first call got, its why "replayed", and starts none; once that computer is let go, it starts none either: use a new key. The computer is held by a run of this server's with no agent, billed while it is held: release it when you are done. It mounts nothing of this server on any provider, so any provider whose keys are here can give one (a vendor's sandbox, GPUs too, on a laptop's server as well): move files in and out with computers_call (files.write, files.read). It is let go on its own once no call came for minutes (default ${HOLD_MINUTES}) and no process you started on it with process.start still runs (nor ended within those minutes), so a long job started that way keeps it, up to the computer's lifetime. A refusal of the run itself (its cap, the token) is answered at once, with no other provider tried.`,
      inputSchema: {
        type: "object", required: ["kind"],
        properties: {
          kind: KIND,
          provider: { type: "string", description: "auto (default): the best provider here for what is needed; or a provider's id from computers_providers." },
          ...NEEDS,
          prefer: PREFER,
          region: REGION,
          minutes: { type: "integer", minimum: 1, maximum: HOLD_MAX_MINUTES, description: `Optional: how long the computer waits with no call, and no process you started with process.start running, before it is let go (default ${HOLD_MINUTES}).` },
          max_cost_usd: { type: "number", exclusiveMinimum: 0, description: "Optional: the most its run may spend, in dollars." },
          idempotency_key: { type: "string", minLength: 1, maxLength: MAX_KEY, description: "Optional: a key of yours for this start, kept a day. A retry with the same key answers the same computer instead of starting another (POST /v2/computers/held's Idempotency-Key). An Idempotency-Key sent to POST /v2/runs never names one." },
        },
      },
      run: routedAs(startCall, START_NAMES),
    },
    {
      name: "computers_call", title: "Call a computer", annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      description: `Sends the computer one protocol call (POST /v2/computers/held/{id}/call) and answers what it answered: {ok: true, value} or {ok: false, error}. Useful methods: exec.run {argv: ["sh", "-c", "..."], timeoutMs?} (its stdout and stderr as text when they are UTF-8; timeoutMs is ${EXEC_MS} when left out, at most ${EXEC_MAX_MS}: longer work is process.start); files.read {path, offset?, length?}, files.write {path, data (base64)}, files.list {path}; process.start {argv} then process.read {id, stream: "stdout", offset} for long work; screen.shot {} on a desktop or a phone (answered as an image, its PNG read whole, up to ${MAX_SHOT_BYTES >> 20} MiB; for a bigger screen ask for a region [x, y, w, h]); input.actions {actions: [{type: "click", at: [x, y]}, {type: "type", text}, ...]} on a desktop or a phone. An answer over ${MAX_TEXT >> 10} KiB is cut: write long output to a file and read it in parts, or use process.read. Each call keeps the computer held for its minutes again.`,
      inputSchema: {
        type: "object", required: ["id", "method"],
        properties: {
          id: { type: "string", description: "The computer's id, from computers_start." },
          method: { type: "string", description: "The protocol method, such as exec.run." },
          params: { type: "object", description: "The method's params." },
        },
      },
      run: async (args, context) => {
        const runId = text(args, "id");
        const method = text(args, "method");
        if (args.params !== undefined && !isObject(args.params)) throw new ArgumentError("params", "wrong_type", "params is an object");
        // The computer refuses an exec.run that names no timeoutMs: one left out is EXEC_MS.
        const given = isObject(args.params) ? args.params : undefined;
        const params = method === "exec.run" && given?.timeoutMs === undefined ? { ...given, timeoutMs: EXEC_MS } : args.params;
        const answer = await context.call(callOf(runId, { method, ...(params === undefined ? {} : { params }) }));
        if (answer.status >= 400 || answer.tooBig) return resultOf(answer);
        const body = json(answer);
        if (method === "screen.shot" && body.ok !== false && isObject(body.value) && body.value.eof === false) return wholeShot(context, runId, body);
        return callResult(method, body);
      },
    },
    {
      name: "computers_list", title: "List held computers", annotations: READ,
      description: "The computers computers_start started that are still held (GET /v2/computers/held): each one's id, provider, kind, state (waiting while it is up for your calls) and until, when it is let go if no call comes before.",
      inputSchema: { type: "object", properties: {} },
      run: routed(() => ({ method: "GET", path: "/computers/held" })),
    },
    {
      name: "computers_release", title: "Release a computer", annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      description: `Lets the computer go (DELETE /v2/computers/held/{id}) and waits until its hold reads released and the run that held it has ended (up to ${RELEASE_MS / 1000} s); the computer is deleted with the run's end. Answers {id, released: true, run_status}: the run's status then, "cancelled" for a computer computers_start held (its agent never started), still "queued" only when its end did not land in time. One already let go answers released too.`,
      inputSchema: { type: "object", required: ["id"], properties: { id: { ...RUN_ID, description: "The computer's id, from computers_start." } } },
      run: routed((args) => ({ method: "DELETE", path: `/computers/held/${id(text(args, "id"))}` })),
    },
  ];
}
