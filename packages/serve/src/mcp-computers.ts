// The MCP endpoint's computer tools (mcp.ts): a coding agent with only this server's MCP endpoint added gets a computer
// from the best provider here, uses it and lets it go. Each tool is routes this server has, called in process with the
// caller's token as every MCP tool's are: computers_start is an inline run (POST /runs) of a one-line agent whose
// definition names the computer, started with hold: true, so its computer comes up and waits for its owner, its agent
// never started (computer-held.ts); computers_call is POST /runs/{id}/computer/call; computers_release is POST
// /runs/{id}/computer/release; computers_list is GET /runs by the label every such run carries. The provider is the
// router's choice (the computer package's routeComputer): the providers Settings → Computers says can run here (GET
// /v2/computers, each one's `why`), ranked by the measured table (ROUTE_TABLE). A client says what it needs, never a
// vendor: an image, GPUs, an isolation at least; the router picks only among providers whose declared configurations
// give them (their descriptors', read with no vendor call), and computers_providers shows what each pick offers.
//
// computers_start's idempotency_key makes a retry answer the computer the first call got: each provider it tries is a
// create under the key and the try's number (key:1, key:2, ...), so a retry reads the runs the first call made, in the
// order it made them (POST /runs with AgentRun-Replay-Only), and never makes another. Those keys are in a space of their
// own (KEY_SPACE), which no client's Idempotency-Key can name, and a run found under one is answered only when it is a
// computer this tool holds (heldStart): any other is refused, never released or cancelled.
//
// Providers are as this server has them (the deps' providers: serve's registryHere, the view a run's start reads), so
// an image the operator names here (E2B's AGENTRUN_E2B_TEMPLATE, Daytona's AGENTRUN_DAYTONA_SNAPSHOT) is one a client
// may ask for, as an agent's setting may name it.
//
// Always listed (mcp.ts mcpEndpoint): tools/list is built once and clients keep it, so one who saves a provider's keys
// after adding this server still sees them. Any holder of a token gets a computer on the providers whose keys this server
// has; with none ready, computers_providers says why for each and computers_start is refused computer_unavailable with
// what it skipped. A server whose token holders must not spend those accounts saves no provider keys. What bounds a
// computer: the token on every call, the hold's idle minutes (computer-held.ts), the run's max_cost_usd, and the janitor.
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { type ComputerSettingKind, configurationOf, type GpuSpec, imageChoicesOf, ISOLATION_NEEDS, offerRefusal, type ProviderEntry, type RoutePick, type RouteRequest, type RouteRow, routeComputer, selectingImage, servingRefusals } from "@parcha/agentrun-computer";
import { CALL_GRACE_MS, CALL_MAX_MS } from "./computer-channel.js";
import { HELD_KINDS, HOLD_MAX_MINUTES, HOLD_MINUTES } from "./computer-held.js";
import { ArgumentError, type Context, id, json, MAX_TEXT, optionalText, ownResult, READ, resultOf, RUN_ID, text, type Tool } from "./mcp-tool.js";
import { isObject, type Json } from "./validate.js";

/** What the computer tools read beyond the routes: the server's providers (its kind registry's, --faux's under --faux),
 *  each as this server has it now (registryHere: the image its operator names here, namedImage, as a run's start reads
 *  it), the measured table they are ranked by, and the clock each pick's age_days is read on (shown only: the rank and
 *  the skips are the table's own, judged against its newest measurement). */
export interface ComputerToolsDeps {
  readonly providers: () => Promise<readonly ProviderEntry[]>;
  readonly table: readonly RouteRow[];
  readonly now: () => Date;
  /** How often computers_start and computers_release read the run while they wait, how long the start waits for one
   *  provider and the release for the run's end (defaults POLL_MS, START_MS, RELEASE_MS): a test's. */
  readonly timing?: { readonly pollMs?: number; readonly startMs?: number; readonly releaseMs?: number };
}

/** A conformance pass more than this many days before the table's newest measurement does not count: its provider is
 *  not offered. The clock never enters it. */
export const MAX_AGE_DAYS = 14;
const DAY_MS = 86_400_000;
/** How long computers_start waits for one provider's computer to come up, and how many providers it tries. */
export const START_MS = 90_000;
export const MAX_TRIES = 3;
/** How long computers_release waits for the hold to read released and its run to end, and a fallback's cleanup for its
 *  run to end. */
export const RELEASE_MS = 30_000;
const END_MS = 15_000;
const POLL_MS = 1_000;
/** An exec.run's timeoutMs when its call names none (the computer refuses an exec.run without one), and the longest one
 *  whose answer comes back: the longest call less the time its answer is given on top (callBudgetMs). */
export const EXEC_MS = 120_000;
export const EXEC_MAX_MS = CALL_MAX_MS - CALL_GRACE_MS;

/** The label every computers_start run carries, which computers_list finds them by. */
export const COMPUTER_LABEL = { key: "agentrun.mcp", value: "computer" } as const;
/** The held agent's instructions, and its run's input: no model reads them, since its agent is never started. */
export const HELD_INSTRUCTIONS = "A computer held for an MCP client, which calls it through the MCP computer tools; no agent runs on it.";
/** The inline agent's version in its source: one more when its definition (below) changes, so a new revision is made. */
const DEFINITION_VERSION = "1";
const PREFERS = ["fast", "cheap"] as const;
const OVER = new Set(["completed", "failed", "cancelled"]);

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

/** What a client needs of a computer (gpu, image, isolation), as the router reads it. */
type Needs = Pick<RouteRequest, "gpu" | "image" | "isolation">;

/** The needs `args` names, each checked for its shape: whether a provider gives them is the router's. */
function needsOf(args: Json): Needs {
  const gpu = args.gpu;
  if (gpu !== undefined && !(isObject(gpu) && Object.keys(gpu).every((key) => key === "type" || key === "count") && typeof gpu.type === "string" && gpu.type !== "" && Number.isSafeInteger(gpu.count) && (gpu.count as number) >= 1)) {
    throw new ArgumentError("gpu", "wrong_type", "gpu is {type, count}: a GPU type a provider declares (computers_providers lists them) and how many, 1 or more");
  }
  const image = optionalText(args, "image");
  const isolation = args.isolation === undefined ? undefined : choice(args, "isolation", ISOLATION_NEEDS);
  return { ...(gpu === undefined ? {} : { gpu: { type: gpu.type as string, count: gpu.count as number } }), ...(image === undefined ? {} : { image }), ...(isolation === undefined ? {} : { isolation }) };
}

/** `name` as one of `options`, or `fallback` when absent. */
function choice<T extends string>(args: Json, name: string, options: readonly T[], fallback?: T): T {
  const value = args[name];
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== "string" || !options.includes(value as T)) throw new ArgumentError(name, value === undefined ? "missing" : "not_an_option", `${name} is one of ${options.join(", ")}`);
  return value as T;
}

/** A run's read as these tools use it (GET /runs/{id}). */
type RunRead = { run_id: string; status: string; error?: { code?: string; message?: string; details?: { reason?: string } } | null; labels?: Record<string, string>; computer?: { kind?: string; provider?: string; image?: string; gpu?: GpuSpec; held?: { state?: string; until?: string } } };

/** What a provider offers a computer of `kind` with `needs`, as its configuration the needs' image selects declares it:
 *  its isolation (its GPUs' where GPUs are asked and they say one), its GPUs (types and the most one computer has, and
 *  the images a GPU computer starts from where the provider takes no other; null for none) and the images `image` may name (imageChoicesOf: the operator's here first; none, the kind's default alone).
 *  `entry` as this server has it (namedImage: the image its operator names, selecting as no image does). */
function offersOf(entry: ProviderEntry | undefined, kind: ComputerSettingKind, needs: Needs): Json {
  const serving = (entry?.capabilities ?? []).filter((one) => servingRefusals(one, kind).length === 0);
  const configuration = configurationOf(serving, entry ? selectingImage(entry, needs.image) : needs.image, entry?.defaultImage?.[kind]);
  const gpu = configuration?.gpu;
  return {
    isolation: (needs.gpu !== undefined ? gpu?.isolation : undefined) ?? configuration?.isolation ?? null,
    gpu: gpu === undefined ? null : { types: [...gpu.types], max: gpu.max, ...(gpu.isolation === undefined ? {} : { isolation: gpu.isolation }), ...(gpu.images === undefined ? {} : { images: [...gpu.images] }) },
    images: entry ? imageChoicesOf(entry, serving, kind) : [],
  };
}

/** A pick as the tools answer it: its numbers, where and when they were measured, how many whole days before `now` that
 *  was (age_days, shown only: it never reorders or removes a pick), its last conformance pass, and why it is demoted when
 *  the sweep measured it with no pass (nulls for a provider the table has no row of); and what it offers (offersOf). */
function pickOf(pick: RoutePick, offers: Json, now: Date): Json {
  if (pick.unmeasured) return { provider: pick.provider, unmeasured: true, in_region: false, boot_ms: null, rtt_ms: null, usd_per_hour: null, measured_from: null, measured_at: null, age_days: null, conformance_passed_at: null, demoted: null, ...offers };
  const row = pick.why;
  const measured = Date.parse(row.measuredAt);
  const ageDays = Number.isFinite(measured) ? Math.max(0, Math.floor((now.getTime() - measured) / DAY_MS)) : null;
  return { provider: pick.provider, unmeasured: false, in_region: pick.inRegion, boot_ms: row.bootMs, rtt_ms: row.rttMs ?? null, usd_per_hour: row.usdPerHour ?? null, measured_from: row.measuredFrom, measured_at: row.measuredAt, age_days: ageDays, conformance_passed_at: row.conformancePassedAt ?? null, demoted: pick.demoted ?? null, ...offers };
}

type Routed = { kind: string; picks: Json[]; skipped: { provider: string; reason: string }[] };

/** The router's answer for each of `kinds`, read off Settings → Computers (GET /v2/computers) in process: a provider is
 *  ready when its view says so and no run here is refused it (runs_refused), else its why is the reason it is skipped.
 *  Only the providers of the server's registry are ranked: a person's own paired computer is no provider to route to;
 *  and of them, only those whose configuration gives `needs`. The view's refusal, when it refuses, as the tool's result. */
async function routeOf(context: Context, deps: ComputerToolsDeps, kinds: readonly string[], prefer: "fast" | "cheap", region: string | undefined, needs: Needs): Promise<Routed[] | Json> {
  const answer = await context.call({ method: "GET", path: "/computers" });
  if (answer.status >= 400) return resultOf(answer);
  const view = json(answer) as { kinds?: { kind: string; providers?: { id: string; ready?: boolean; why?: string; runs_refused?: string | null }[] }[] };
  const here = await deps.providers();
  const now = deps.now();
  return kinds.map((kind) => {
    const listed = new Map((view.kinds?.find((one) => one.kind === kind)?.providers ?? []).map((one) => [one.id, one]));
    const ready = (provider: string): string | undefined => {
      const one = listed.get(provider);
      if (!one) return `this server does not offer it for a ${kind} computer`;
      if (one.runs_refused) return one.runs_refused;
      return one.ready === true ? undefined : (one.why ?? "it is not ready on this server");
    };
    const providers = here.filter((one) => one.kinds.includes(kind as ComputerSettingKind));
    const routed = routeComputer({ kind: kind as ComputerSettingKind, prefer, ...(region === undefined ? {} : { region }), ...needs }, { providers, ready }, deps.table, { maxAgeDays: MAX_AGE_DAYS });
    const offers = (pick: RoutePick) => offersOf(providers.find((one) => one.id === pick.provider), kind as ComputerSettingKind, needs);
    return { kind, picks: routed.picks.map((pick) => pickOf(pick, offers(pick), now)), skipped: routed.skipped.map(({ provider, reason }) => ({ provider, reason })) };
  });
}

/** A whole number from 1 to HOLD_MAX_MINUTES, or undefined when absent. */
function minutesOf(args: Json): number | undefined {
  const value = args.minutes;
  if (value === undefined) return undefined;
  if (!(Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= HOLD_MAX_MINUTES)) throw new ArgumentError("minutes", "not_an_option", `minutes is a whole number from 1 to ${HOLD_MAX_MINUTES}`);
  return value as number;
}

/** The inline run that holds a computer of `kind` on `provider` with `needs`' image and GPUs: its agent one line long,
 *  never started (hold: true). A version's definition never changes (an inline agent's), so each computer setting is an
 *  agent of its own: the needs' digest is in its external id. */
function heldRunBody(kind: string, provider: string, needs: Needs, minutes: number | undefined, maxCost: unknown): Json {
  const pinned = { ...(needs.image === undefined ? {} : { image: needs.image }), ...(needs.gpu === undefined ? {} : { gpu: { type: needs.gpu.type, count: needs.gpu.count } }) };
  const digest = Object.keys(pinned).length === 0 ? "" : `-${createHash("sha256").update(JSON.stringify(pinned)).digest("hex").slice(0, 12)}`;
  return {
    external: { source: "mcp", kind: "computer", id: `${kind}-${provider}${digest}`, version: DEFINITION_VERSION },
    definition: { name: `MCP ${kind} on ${provider}`, instructions: HELD_INSTRUCTIONS, tools: [], computer: { kind, provider, ...pinned } },
    input: { content: HELD_INSTRUCTIONS },
    hold: true,
    ...(minutes === undefined ? {} : { hold_minutes: minutes }),
    ...(maxCost === undefined ? {} : { max_cost_usd: maxCost }),
    labels: { [COMPUTER_LABEL.key]: COMPUTER_LABEL.value },
  };
}

/** The most characters of an idempotency_key: the key a try is made under adds KEY_SPACE and its number to it, within the
 *  routes' 255. */
export const MAX_KEY = 200;

/** The space computers_start's keys are in on POST /runs, before the caller's key: a name between line feeds, which no
 *  HTTP header can carry (RFC 9110 field values; RFC 9113 refuses one too), so no client's Idempotency-Key is ever one
 *  of these, and only this tool's in-process call (mcp.ts) makes one. A plain POST /runs under "job:1" and a start under
 *  idempotency_key "job" are two keys. */
export const KEY_SPACE = "\nmcp.computers_start\n";
/** The Idempotency-Key try `n` of a start under the caller's `key` is made under. */
const keyOf = (key: string, n: number): string => `${KEY_SPACE}${key}:${n}`;

/** Whether `run` is a computer computers_start holds: it carries COMPUTER_LABEL and was started with hold: true (its
 *  computer reads `held`, from "starting" on). A replay answers no other run, nor lets one go. */
const heldStart = (run: RunRead): boolean => run.labels?.[COMPUTER_LABEL.key] === COMPUTER_LABEL.value && run.computer?.held !== undefined;

/** The run a try `n` made under `key` (POST /runs with AgentRun-Replay-Only): its id, none when no run was made under it,
 *  or the route's refusal (a create still at work under it, 409 idempotency_in_progress) as the tool's result. */
async function madeUnder(context: Context, key: string, n: number): Promise<{ runId: string } | { none: true } | { refused: Json }> {
  const answer = await context.call({ method: "POST", path: "/runs", body: {}, headers: { "idempotency-key": keyOf(key, n), "agentrun-replay-only": "true" } });
  if (answer.status === 404) return { none: true };
  if (answer.status >= 400) return { refused: resultOf(answer) };
  return { runId: String(json(answer).run_id) };
}

async function readRun(context: Context, runId: string): Promise<RunRead | { refused: string }> {
  const answer = await context.call({ method: "GET", path: `/runs/${id(runId)}` });
  if (answer.status >= 400) return { refused: String((json(answer).error as { message?: string } | undefined)?.message ?? `GET /runs/${runId} answered ${answer.status}`) };
  return json(answer) as unknown as RunRead;
}

const errorWords = (run: RunRead): string => (run.error?.code ? `${run.error.code}: ${run.error.message ?? ""}`.trim() : `the run ended ${run.status} before its computer came up`);

/** Run `runId` read every pollMs until its computer is up and held ("waiting"), it ended, or startMs passed. */
async function untilUp(context: Context, runId: string, pollMs: number, startMs: number): Promise<{ up: true; run: RunRead } | { up: false; outcome: string; code?: string; reason?: string }> {
  const deadline = Date.now() + startMs;
  for (;;) {
    const run = await readRun(context, runId);
    if ("refused" in run) return { up: false, outcome: run.refused };
    const held = run.computer?.held?.state;
    if (held === "waiting") return { up: true, run };
    // The hold can read released before the run read has its terminal status and error.
    if (OVER.has(run.status)) return { up: false, outcome: errorWords(run), ...(run.error?.code ? { code: run.error.code } : {}), ...(run.error?.details?.reason ? { reason: run.error.details.reason } : {}) };
    if (Date.now() + pollMs > deadline) return { up: false, outcome: `its computer was not up within ${startMs / 1000} s` };
    await sleep(pollMs);
  }
}

/** Leaves nothing of run `runId`: its computer released where one is held, the run cancelled where it has not ended, and
 *  read until it has (END_MS). What was left, in words: "nothing", or the run's status when it did not end in time. */
async function letGo(context: Context, runId: string, pollMs: number): Promise<string> {
  let run = await readRun(context, runId);
  if ("refused" in run) return run.refused;
  const held = run.computer?.held?.state;
  if (held !== undefined && held !== "released" && held !== "starting") await context.call({ method: "POST", path: `/runs/${id(runId)}/computer/release`, body: {} });
  if (!OVER.has(run.status)) await context.call({ method: "POST", path: `/runs/${id(runId)}/cancel` });
  const deadline = Date.now() + END_MS;
  while (!OVER.has(run.status)) {
    if (Date.now() > deadline) return `the run still reads ${run.status}`;
    await sleep(pollMs);
    const read = await readRun(context, runId);
    if ("refused" in read) return read.refused;
    run = read;
  }
  return "nothing";
}

/** An error result of the tools' own, in the routes' envelope. */
const refusal = (context: Context, code: string, message: string, details?: Json): Json => ownResult({ error: { code, message, ...(details ? { details } : {}), request_id: context.requestId } }, true);

/** Needs as words, after a computer's: " with 1 H100, image cuda, isolated by microvm or more". */
const needsWords = (needs: Needs): string =>
  `${needs.gpu ? ` with ${needs.gpu.count} ${needs.gpu.type}` : ""}${needs.image ? `, image ${needs.image}` : ""}${needs.isolation ? `, isolated by ${needs.isolation} or more` : ""}`;
/** A computer as words: "a sandbox on modal with 1 H100". */
const computerWords = (kind: string, provider: string, needs: Needs): string => `a ${kind} on ${provider}${needsWords(needs)}`;

/** How run `run`, made under an idempotency_key, differs from what a retry under the key asks (`kind`, `named` unless
 *  auto, `needs`), in words; undefined when it does not. Its image and GPUs are read off the run; its isolation off its
 *  provider's offer (`entry`), as every provider the first call tried gave that call's needs. */
function differs(run: RunRead, kind: string, named: string, needs: Needs, entry: ProviderEntry | undefined): string | undefined {
  const had: NonNullable<RunRead["computer"]> = run.computer ?? {};
  const same = had.kind === kind && (named === "auto" || had.provider === named) && had.image === needs.image && had.gpu?.type === needs.gpu?.type && had.gpu?.count === needs.gpu?.count
    && (entry === undefined || offerRefusal({ kind: kind as ComputerSettingKind, ...needs }, entry) === undefined);
  return same ? undefined : computerWords(String(had.kind), String(had.provider), { ...(had.gpu ? { gpu: had.gpu } : {}), ...(had.image ? { image: had.image } : {}) });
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
    const answer = await context.call({ method: "POST", path: `/runs/${id(runId)}/computer/call`, body: { method: "screen.read", params: { id: value.id, offset: have } } });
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

/** The computer tools, over the server's providers and table (`deps`). */
export function computerTools(deps: ComputerToolsDeps): Tool[] {
  const pollMs = deps.timing?.pollMs ?? POLL_MS;
  const startMs = deps.timing?.startMs ?? START_MS;
  const releaseMs = deps.timing?.releaseMs ?? RELEASE_MS;
  return [
    {
      name: "computers_providers", title: "Rank computer providers", annotations: READ,
      description: `Which providers can give a computer of kind here, best first, and why each other one can't (GET /v2/computers, ranked by measured boot time, round trip and price). With gpu, image or isolation, only the providers that give them are picks; each other one is skipped saying why ("this provider offers no GPU", its GPU types, its isolation). Each pick has its numbers (boot_ms, rtt_ms, usd_per_hour), where and when they were measured (measured_from, measured_at), how many days ago that was on this server's clock (age_days: shown only, it never reorders or removes a pick) and its last conformance pass (conformance_passed_at); unmeasured: true is a provider with no measurement, ranked after every measured one that passed. A provider measured with no conformance pass on record is offered last, demoted saying why (demoted); one whose last pass is more than ${MAX_AGE_DAYS} days before the table's newest measurement is skipped. And what it offers: isolation (container, gvisor, microvm, vm or machine; a GPU computer's where gpu is asked), gpu ({types, max}, the types by the vendor's own names, and images where a GPU computer starts from those alone; null for none) and images (the names image takes; empty: the kind's default alone). With kind, the answer is {kind, picks, skipped}; without it, {kinds: [...]}, one for each of ${HELD_KINDS.join(", ")}.`,
      inputSchema: { type: "object", properties: { kind: KIND, prefer: PREFER, region: REGION, ...NEEDS } },
      run: async (args, context) => {
        const kind = args.kind === undefined ? undefined : choice(args, "kind", HELD_KINDS);
        const routed = await routeOf(context, deps, kind ? [kind] : HELD_KINDS, choice(args, "prefer", PREFERS, "fast"), optionalText(args, "region"), needsOf(args));
        if (!Array.isArray(routed)) return routed;
        return ownResult(kind ? (routed[0] as unknown as Json) : { kinds: routed as unknown as Json[] });
      },
    },
    {
      name: "computers_start", title: "Start a computer", annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      description: `Gets a computer of kind and waits until it is up (up to ${START_MS / 1000} s a provider), then answers its id, for computers_call and computers_release, and what it got as its run reads it (image, gpu: null for the kind's default image, for no GPU). Say what it needs, not which vendor: gpu, image and isolation pick only among the providers that give them. provider "auto" (default) takes computers_providers' picks in order: when one can't start a computer (at capacity, or its start fails), its run is let go and the next is tried, up to ${MAX_TRIES}; tried says what came of each. A named provider is tried alone, and refused in words when it can't give what is needed. idempotency_key: a retry with the same key (and the same arguments) answers the computer the first call got, its why "replayed", and starts none; once that computer is let go, it starts none either: use a new key. The computer is held by a run of this server's (POST /v2/runs with hold: true; its agent never starts), billed while it is held: release it when you are done. It is let go on its own once no call came for minutes (default ${HOLD_MINUTES}) and no process you started on it with process.start still runs (nor ended within those minutes), so a long job started that way keeps it, up to the computer's lifetime. A refusal of the run itself (its cap, the token, the agent) is answered at once, with no other provider tried.`,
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
          idempotency_key: { type: "string", minLength: 1, maxLength: MAX_KEY, description: "Optional: a key of yours for this start, kept a day. A retry with the same key answers the same computer instead of starting another. These keys are this tool's own: an Idempotency-Key sent to POST /v2/runs never names one." },
        },
      },
      run: async (args, context) => {
        const kind = choice(args, "kind", HELD_KINDS);
        const named = optionalText(args, "provider") ?? "auto";
        const prefer = choice(args, "prefer", PREFERS, "fast");
        const region = optionalText(args, "region");
        const minutes = minutesOf(args);
        const needs = needsOf(args);
        const key = optionalText(args, "idempotency_key");
        if (key !== undefined && key.length > MAX_KEY) throw new ArgumentError("idempotency_key", "wrong_type", `idempotency_key is 1 to ${MAX_KEY} characters`);
        const tried: Json[] = [];
        /** What came of run `runId` on `provider`: its computer up (the answer), or, let go, the refusal that stops the
         *  walk when its end was not seen (it may still bring a computer up), else undefined, said in `tried`. */
        const attempt = async (runId: string, provider: string, why: Json | string): Promise<Json | undefined> => {
          const up = await untilUp(context, runId, pollMs, startMs);
          if (up.up) {
            tried.push({ provider, run_id: runId, outcome: "up" });
            const had = up.run.computer;
            return ownResult({ id: runId, provider, kind, until: had?.held?.until ?? null, image: had?.image ?? null, gpu: had?.gpu ?? null, why, tried });
          }
          const left = await letGo(context, runId, pollMs);
          tried.push({ provider, run_id: runId, outcome: up.outcome, ...(up.code ? { code: up.code } : {}), ...(up.reason ? { reason: up.reason } : {}), left });
          if (left !== "nothing") return refusal(context, "computer_cleanup_unconfirmed", `${provider} did not start a ${kind} computer and its run ${runId} was not seen to end (${left}), so no other provider was tried: release it with computers_release, or read computers_list`, { id: runId, tried });
          return undefined;
        };
        const triedWords = () => tried.map((one) => `${String(one.provider)} (${String(one.outcome)})`).join("; ");

        // A retry: the runs the first call made under the key, in the order it made them, until one is up. None is made.
        const first = key === undefined ? undefined : await madeUnder(context, key, 1);
        if (first && "refused" in first) return first.refused;
        if (key !== undefined && first && "runId" in first) {
          for (let n = 1; n <= MAX_TRIES; n++) {
            const made = n === 1 ? first : await madeUnder(context, key, n);
            if ("refused" in made) return made.refused;
            if ("none" in made) break;
            const run = await readRun(context, made.runId);
            if ("refused" in run) return refusal(context, "not_found", run.refused);
            // A run no start of this tool made is never taken for one: answered, it would be let go once it did not read held.
            if (!heldStart(run)) return refusal(context, "idempotency_mismatch", `the run under this idempotency_key, ${made.runId}, is no computer computers_start holds, so it was left as it is: send a new key for a computer`, { id: made.runId });
            const other = differs(run, kind, named, needs, (await deps.providers()).find((one) => one.id === run.computer?.provider));
            if (other !== undefined) return refusal(context, "idempotency_mismatch", `this idempotency_key started ${other}, not ${named === "auto" ? `a ${kind} computer${needsWords(needs)}` : computerWords(kind, named, needs)}: send a new key for another computer`, { id: made.runId });
            const answered = await attempt(made.runId, String(run.computer?.provider), "replayed");
            if (answered !== undefined) return answered;
          }
          return refusal(context, "computer_unavailable", `the computer started with this idempotency_key is let go, or never came up: ${triedWords()}. A new key starts another`, { tried });
        }

        let candidates: { provider: string; why: Json | "named" }[];
        if (named === "auto") {
          const routed = await routeOf(context, deps, [kind], prefer, region, needs);
          if (!Array.isArray(routed)) return routed;
          const [{ picks, skipped }] = routed as [Routed];
          if (picks.length === 0) return refusal(context, "computer_unavailable", `no provider can give a ${kind} computer${needsWords(needs)} here`, { skipped: skipped as unknown as Json[] });
          candidates = picks.slice(0, MAX_TRIES).map((one) => ({ provider: String(one.provider), why: one }));
        } else {
          // Named: its offer alone is checked here; whether it can run here is the run's to refuse, in its words.
          const entry = (await deps.providers()).find((one) => one.id === named);
          const why = entry && offerRefusal({ kind, ...needs }, entry);
          if (why !== undefined) return refusal(context, "computer_unavailable", `${named} can't give a ${kind} computer${needsWords(needs)}: ${why}`, { provider: named, reason: why });
          candidates = [{ provider: named, why: "named" }];
        }
        for (const [index, { provider, why }] of candidates.entries()) {
          const created = await context.call({ method: "POST", path: "/runs", body: heldRunBody(kind, provider, needs, minutes, args.max_cost_usd), ...(key === undefined ? {} : { headers: { "idempotency-key": keyOf(key, index + 1) } }) });
          if (created.status >= 400) {
            const refused = resultOf(created);
            return tried.length && isObject(refused.structuredContent) ? ownResult({ ...refused.structuredContent, tried }, true) : refused;
          }
          const answered = await attempt(String(json(created).run_id), provider, why);
          if (answered !== undefined) return answered;
        }
        return refusal(context, "computer_unavailable", `no provider started a ${kind} computer: ${triedWords()}`, { tried });
      },
    },
    {
      name: "computers_call", title: "Call a computer", annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      description: `Sends the computer one protocol call (POST /v2/runs/{id}/computer/call) and answers what it answered: {ok: true, value} or {ok: false, error}. Useful methods: exec.run {argv: ["sh", "-c", "..."], timeoutMs?} (its stdout and stderr as text when they are UTF-8; timeoutMs is ${EXEC_MS} when left out, at most ${EXEC_MAX_MS}: longer work is process.start); files.read {path, offset?, length?}, files.write {path, data (base64)}, files.list {path}; process.start {argv} then process.read {id, stream: "stdout", offset} for long work; screen.shot {} on a desktop or a phone (answered as an image, its PNG read whole, up to ${MAX_SHOT_BYTES >> 20} MiB; for a bigger screen ask for a region [x, y, w, h]); input.actions {actions: [{type: "click", at: [x, y]}, {type: "type", text}, ...]} on a desktop or a phone. An answer over ${MAX_TEXT >> 10} KiB is cut: write long output to a file and read it in parts, or use process.read. Each call keeps the computer held for its minutes again.`,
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
        const answer = await context.call({ method: "POST", path: `/runs/${id(runId)}/computer/call`, body: { method, ...(params === undefined ? {} : { params }) } });
        if (answer.status >= 400 || answer.tooBig) return resultOf(answer);
        const body = json(answer);
        if (method === "screen.shot" && body.ok !== false && isObject(body.value) && body.value.eof === false) return wholeShot(context, runId, body);
        return callResult(method, body);
      },
    },
    {
      name: "computers_list", title: "List held computers", annotations: READ,
      description: "The computers computers_start started that are still held (GET /v2/runs by their label, then GET /v2/runs/{id} for each not ended): each one's id, provider, kind, state (waiting while it is up for your calls) and until, when it is let go if no call comes before.",
      inputSchema: { type: "object", properties: {} },
      run: async (_args, context) => {
        const held: Json[] = [];
        let cursor: string | undefined;
        do {
          const answer = await context.call({ method: "GET", path: "/runs", query: { label: `${COMPUTER_LABEL.key}:${COMPUTER_LABEL.value}`, limit: 100, ...(cursor ? { cursor } : {}) } });
          if (answer.status >= 400) return resultOf(answer);
          const page = json(answer) as { runs?: RunRead[]; next_cursor?: string | null };
          // A run listed carries no computer field: each one not ended is read for its hold.
          for (const listed of page.runs ?? []) {
            if (OVER.has(listed.status)) continue;
            const run = await readRun(context, listed.run_id);
            const state = "refused" in run ? undefined : run.computer?.held?.state;
            if ("refused" in run || OVER.has(run.status) || state === undefined || state === "released") continue;
            held.push({ id: run.run_id, provider: run.computer?.provider ?? null, kind: run.computer?.kind ?? null, state, until: run.computer?.held?.until ?? null });
          }
          cursor = page.next_cursor ?? undefined;
        } while (cursor);
        return ownResult({ computers: held });
      },
    },
    {
      name: "computers_release", title: "Release a computer", annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      description: `Lets the computer go (POST /v2/runs/{id}/computer/release) and waits until its hold reads released and the run that held it has ended (up to ${RELEASE_MS / 1000} s); the computer is deleted with the run's end. Answers {id, released: true, run_status}: the run's status then, "cancelled" for a computer computers_start held (its agent never started), still "queued" only when its end did not land in time. One already let go answers released too.`,
      inputSchema: { type: "object", required: ["id"], properties: { id: { ...RUN_ID, description: "The computer's id, from computers_start." } } },
      run: async (args, context) => {
        const runId = text(args, "id");
        const answer = await context.call({ method: "POST", path: `/runs/${id(runId)}/computer/release`, body: {} });
        // 404 is a run that holds none, or one already let go: the read says which.
        if (answer.status >= 400 && answer.status !== 404) return resultOf(answer);
        const deadline = Date.now() + releaseMs;
        for (;;) {
          const run = await readRun(context, runId);
          if ("refused" in run) return refusal(context, "not_found", run.refused);
          const state = run.computer?.held?.state;
          const late = Date.now() + pollMs > deadline;
          // Released, the run ends next (a hold whose agent never started ends cancelled, the runner's adapter loop): read
          // until it has, so the answer says how it ended rather than the "queued" an unstarted run reads until then.
          if (state === "released" && (OVER.has(run.status) || late)) return ownResult({ id: runId, released: true, run_status: run.status });
          if (state !== "released" && answer.status === 404) return resultOf(answer);
          if (state !== "released" && late) return refusal(context, "computer_not_released", `run ${runId}'s hold reads ${state ?? "nothing"} ${releaseMs / 1000} s after its release`);
          await sleep(pollMs);
        }
      },
    },
  ];
}
