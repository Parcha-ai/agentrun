// The MCP endpoint's computer tools (mcp.ts): a coding agent with only this server's MCP endpoint added gets a computer
// from the best provider here, uses it and lets it go. Each tool is one of the held computers' routes
// (computers-held.ts), called in process with the caller's token as every MCP tool's are, so it ranks, starts, falls
// back and lets go exactly as GET /v2/computers/providers, POST /v2/computers/held and the rest do, and a route's
// refusal is the tool's error. What is the tool's own is how an answer reads in a client's context: computers_call's
// screen shot as an image (read whole), its output as text where it is UTF-8, a long read answered whole with fewer
// bytes (fittedRead) and any other long answer cut at MAX_TEXT.
//
// Always listed (mcp.ts mcpEndpoint): tools/list is built once and clients keep it, so one who saves a provider's keys
// after adding this server still sees them. Any holder of a token gets a computer on the providers whose keys this server
// has; with none ready, computers_providers says why for each and computers_start is refused computer_unavailable with
// what it skipped. A server whose token holders must not spend those accounts saves no provider keys.
//
// computers_exec is POST /v2/computers/held/{id}/exec, a command in the background. A client that takes MCP tasks
// (mcp-tasks.ts) gets it as a task, `exec:<computer id>:<process id>`, followed below (EXEC_TASKS); any other gets the
// process's id with a poll line whose waits stay under the 60 s a stock Claude Code cuts a silent tool call at.
//
// No tool stays silent for that 60 s (mcp.ts answers any past MCP_TIMING.answerMs in words, lateResult): computers_start
// answers a task or `starting` with its idempotency_key (one it made when none was given) once its start outlives startMs, and a
// retry with that key moves the same start on; computers_list lists the starts still on their way as stored, moving none;
// computers_call asks the computer to wait EXEC_MS at most; computers_release answers its release requested once it
// outlives startMs.
import { actStepsMs, batchMs, DEFAULT_ACTION_MS, DEFAULT_DRAG_MS, DEFAULT_EXPECT_MS, ISOLATION_NEEDS, KEY_SETTLE_MS, MAX_SETTLE_MS, SET_HOLD_MS, TAP_GAP_MS, UI_CLICK_GAP_MS, UI_RIGHT_CLICK_MS, UI_SCROLL_GAP_MS, UI_SIGN_MS, UI_TYPE_FOCUS_MS } from "@parcha/agentrun-computer";
import { EXEC_TAIL, ExecError, type ExecRead, killExec, type ProcessCall, processOf, readExec, splitAt, type StreamTail, textOf, WAIT_MS } from "./computer-exec.js";
import { HELD_KINDS, HOLD_MAX_MINUTES, HOLD_MINUTES } from "./computer-held.js";
import { COMPUTER_LABEL, JOB, MAX_AGE_DAYS, MAX_KEY, MAX_NAME, MAX_SECONDS, MAX_TRIES, maxSecondsOf, PREFERS, RELEASE_MS, SIZE_FILE, START_MS, WALK, windowsOf } from "./computers-held.js";
import { MAX_IGNORE, MAX_PUSH_BYTES } from "./computers-push.js";
import { UUIDV7, uuidv7Ms } from "./ids.js";
import { COMPUTER_OUTPUT } from "./mcp-computer-schemas.js";
import { codeTools } from "./mcp-code.js";
import { declaresTasks, gone, INTERNAL, notFound, TaskError, type TaskKind } from "./mcp-tasks.js";
import { type Answered, ArgumentError, type Call, type Context, id, json, keyHeader, MAX_TEXT, MCP_TIMING, ownResult, pick, READ, resultOf, RUN_ID, text, type Tool, withKey, within, without } from "./mcp-tool.js";
import { isTerminalStatus } from "./run-status.js";
import { isObject, type Json } from "./validate.js";
import { MAX_ASKED_NAME } from "./volume-owner.js";

/** The longest computers_call asks the computer to wait, under the 60 s a stock Claude Code cuts a silent tool call at:
 *  an exec.run's timeoutMs (and its default: the computer refuses an exec.run without one), a process.wait's, the timed
 *  actions of an input.actions batch, and a ui.act's steps, settle and expect together (actBudget). */
export const EXEC_MS = WAIT_MS;
const CALL_GUIDANCE = `Short calls only (${MCP_TIMING.answerMs / 1000} s). Long: computers_exec (MCP Tasks: tasks/get, else process.wait/process.read).`;
const INPUT_ACTIONS = 'Desktop input.actions {actions:[{type:"click",at: [x, y]},{type:"type",text},{type:"key",keys},{type:"scroll",dy:1,unit:"clicks"},{type:"drag",path}]}. Phone: tap, swipe.';
/** How long exec.run's guard waits after SIGTERM before SIGKILL (computerd's execrun.KillGrace). */
const KILL_GRACE_S = 2;
/** Whether a run's status says it ended (run-status.ts). */
const ended = (status: unknown): boolean => typeof status === "string" && isTerminalStatus(status);

export const COMPUTER_INSTRUCTIONS =
  "For a computer of your own (a sandbox, a desktop or a phone): computers_providers says which providers can give one here, best first; computers_start gets one and waits until it is up; computers_call sends it protocol calls (exec.run, files.*, screen.shot, input.*); computers_exec runs a long command in the background, the computer held while it runs; computers_push unpacks a tar of your code into a folder on it (skipped when the files are the same as last time); computers_port opens a port a program on it listens on (a model server) to clients elsewhere, through the provider's own tunnel and guarded by its token; computers_release lets it go. A sandbox's volumes (computers_start) are named volumes that outlive it: computers_volumes lists them, computers_volume_delete deletes one. computers_code runs a script over all of them in one tool call (start, fan commands out with Promise.all, release, return a summary); computers_search shows the typed API it calls, with each tool's full docs. Release every computer you start once you are done: it is billed while it is held. computers_list shows the ones still held.";

const KIND = { type: "string", enum: [...HELD_KINDS], description: "sandbox (a Linux machine with a shell and files), desktop (a screen, a pointer and keys) or phone." };
const PREFER = { type: "string", enum: [...PREFERS], description: "fast (default): least boot time, then least round trip. cheap: least price an hour, then least boot time." };
const REGION = { type: "string", description: "Optional: where you are, as the table names places (us, render): numbers measured from there rank first." };
const GPU = {
  type: "object", required: ["type", "count"], additionalProperties: false,
  properties: { type: { type: "string", description: "A GPU type by the vendor's own name, as computers_providers lists each pick's gpu.types: \"H100\", \"A100-80GB\"." }, count: { type: "integer", minimum: 1, description: "How many, at most the pick's gpu.max." } },
  description: "Optional, a sandbox's alone: the GPUs it needs. Only providers that declare that type and count are picked.",
};
const IMAGE = { type: "string", description: "Optional: the image the computer starts from, by the name its provider offers it under for the kind (computers_providers lists each pick's images), or a sandbox's own image where a pick's own_images takes one (a registry ref, an image id). Absent: the kind's default. Only providers that offer it are picked." };
/** computers_start's image: a name as IMAGE, or a sandbox's spec to build. */
const START_IMAGE = {
  anyOf: [
    IMAGE,
    {
      type: "object", required: ["from"], additionalProperties: false,
      properties: {
        from: { type: "string", minLength: 1, description: "The registry image the build starts FROM: \"python:3.12-slim\"." },
        build: { type: "array", items: { type: "string", minLength: 1 }, description: "Shell steps, one line each, run in order as root: [\"pip install requests\"]." },
        env: { type: "object", additionalProperties: { type: "string" }, description: "Variables set in the image and its steps, as a Dockerfile ENV sets them ($NAME expands from the base image: PATH=/opt/venv/bin:$PATH): never a secret, as the image holds it." },
      },
      description: "A sandbox's image built from a spec, on a provider whose pick says own_images.builds. Built once per provider account and spec, then pinned: the same spec starts from the same image with no build. A first build takes minutes, so follow the task or call computers_start again with its idempotency_key. The answer's image.id names the built image for later starts.",
    },
  ],
  description: "Optional: the image the computer starts from: a name, or {from, build, env} to build. Absent: the kind's default.",
};
const ISOLATION = { type: "string", enum: [...ISOLATION_NEEDS], description: "Optional: the least isolation the computer may have. container < gvisor < microvm = vm < machine: a container shares its host's kernel; gVisor runs a kernel of its own in user space; a microVM and a VM each run a guest kernel behind a hypervisor (one level); a machine is hardware of its own. Only providers isolated at that level or above are picked." };
const SIZE = { type: "string", minLength: 1, description: "Optional, a sandbox's or a desktop's: one of a provider's sizes by name, as computers_providers lists each pick's sizes.types (\"cpu-4x8\", \"standard-2\"). Only providers that have a size of that name are picked. Not with cpus or memory_gb." };
const CPUS = { type: "number", exclusiveMinimum: 0, description: `Optional, a sandbox's or a desktop's: the least CPUs it has. A provider that sizes each computer as asked (sizes.range) gives that many, with gpu too; one with named sizes gives the smallest that holds it (and memory_gb); a GPU computer whose provider fixes its size (sizes.gpus per_gpu) has that size; one whose sizes can't hold it is skipped saying why. The answer's size is what was given, and the computer's programs read it in ${SIZE_FILE} (JSON, the answer's size_file) and commands as AGENTRUN_CPUS (computers_exec's, and computers_call's exec.run and process.start): inside a Modal sandbox nproc counts physical cores (2 CPUs each), so 8 CPUs reads 4.` };
const MEMORY_GB = { type: "number", exclusiveMinimum: 0, description: `Optional, a sandbox's or a desktop's: the least memory it has, in GB, picked as cpus is. Its programs read it in ${SIZE_FILE} and its commands as AGENTRUN_MEMORY_MB (computers_exec's, and computers_call's exec.run and process.start): inside a Modal sandbox free and /proc/meminfo show less than this (gVisor reads out a smaller request); the limit asked is what its programs get.` };
const NEEDS = { gpu: GPU, image: IMAGE, isolation: ISOLATION, size: SIZE, cpus: CPUS, memory_gb: MEMORY_GB };
const VOLUMES = { type: "object", additionalProperties: { type: "string", maxLength: MAX_ASKED_NAME }, description: `Optional, a sandbox's alone: named volumes to mount, by absolute path ({"/data": "my-cache"}), each name ${MAX_ASKED_NAME} characters at most. Each is made on the provider where missing and outlives the computer: a computer started later with the same name reads what this one wrote. Only providers that keep named volumes are picked, no other provider is tried when the first can't start it, and a name used before pins the start to its provider. computers_volumes lists them; computers_volume_delete deletes one.` };
/** The size arguments, which the routes take under the same names. */
const SIZE_ARGS = ["size", "cpus", "memory_gb"];

/** A tool's gpu argument as the routes take it: {type, count} as given (the route checks their values); anything else is
 *  refused on `gpu`, the tool's own name for it. */
function gpuOf(args: Json): Json | undefined {
  const gpu = args.gpu;
  if (gpu === undefined) return undefined;
  if (!isObject(gpu) || !Object.keys(gpu).every((key) => key === "type" || key === "count")) throw new ArgumentError("gpu", "wrong_type", "gpu is {type, count}: a GPU type a provider declares (computers_providers lists them) and how many, 1 or more");
  return gpu;
}

/** A route's answer as a tool's result, an input_invalid refusal's fields named by `names` (the route's field, the
 *  tool's argument). */
function answeredAs(answer: Answered, names: Readonly<Record<string, string>>): Json {
  if (answer.status !== 422 || answer.tooBig) return resultOf(answer);
  const body = json(answer);
  const error = body.error;
  if (!isObject(error) || !Array.isArray(error.fields)) return resultOf(answer);
  const fields = error.fields.map((one) => {
    const field = isObject(one) && typeof one.field === "string" ? toolField(one.field, names) : undefined;
    return field === undefined ? one : { ...one, field };
  });
  return ownResult({ ...body, error: { ...error, fields } }, true);
}

/** A route's field as the tool names it: an exact name, or a part of one (`needs.gpu[1].count` is `gpu[1].count`). */
function toolField(field: string, names: Readonly<Record<string, string>>): string | undefined {
  if (names[field] !== undefined) return names[field];
  const prefix = Object.keys(names).filter((name) => field.startsWith(name + "[") || field.startsWith(name + ".")).sort((a, b) => b.length - a.length)[0];
  return prefix === undefined ? undefined : names[prefix] + field.slice(prefix.length);
}

/** The providers whose required keys this server has not saved (GET /v2/computers: a provider's `required` secrets, each
 *  one's `set`), by id: a token's holder can't save them, so a skip that says to is one name in `unconfigured` instead. */
async function unconfiguredOf(context: Context): Promise<Set<string>> {
  const answer = await context.call({ method: "GET", path: "/computers" });
  if (answer.status >= 400 || answer.tooBig) return new Set();
  const kinds = json(answer).kinds;
  const ids = new Set<string>();
  for (const kind of Array.isArray(kinds) ? kinds.filter(isObject) : []) {
    for (const provider of Array.isArray(kind.providers) ? kind.providers.filter(isObject) : []) {
      const set = new Set((Array.isArray(provider.secrets) ? provider.secrets.filter(isObject) : []).filter((one) => one.set === true).map((one) => one.name));
      if (Array.isArray(provider.required) && provider.required.some((name) => !set.has(name))) ids.add(String(provider.id));
    }
  }
  return ids;
}

/** A routed kind's answer ({picks, skipped}) with each skipped provider of `unconfigured` moved to `unconfigured`, by id. */
function collapsed(routed: Json, unconfigured: ReadonlySet<string>): Json {
  if (!Array.isArray(routed.skipped)) return routed;
  const kept = routed.skipped.filter((one) => !(isObject(one) && unconfigured.has(String(one.provider))));
  const names = routed.skipped.filter((one) => isObject(one) && unconfigured.has(String(one.provider))).map((one) => String((one as Json).provider));
  return { ...routed, skipped: kept, unconfigured: names };
}

/** computers_providers: GET /computers/providers, each kind's providers with no keys here as one `unconfigured` list. */
async function providersRun(args: Json, context: Context): Promise<Json> {
  const answer = await context.call(providersCall(args));
  if (answer.status >= 400 || answer.tooBig) return answeredAs(answer, PROVIDERS_NAMES);
  const unconfigured = await unconfiguredOf(context);
  const body = json(answer);
  return ownResult(Array.isArray(body.kinds) ? { ...body, kinds: body.kinds.filter(isObject).map((one) => collapsed(one, unconfigured)) } : collapsed(body, unconfigured));
}
/** The query parameters of GET /computers/providers that are a tool argument of another name. */
const PROVIDERS_NAMES = { gpu_type: "gpu", gpu_count: "gpu" };
/** The body fields of POST /computers/held that are a tool argument of another name. */
const START_NAMES = { hold_minutes: "minutes", "limits.max_seconds": "max_seconds", "needs.gpu": "gpu", "needs.image": "image", "needs.isolation": "isolation", "needs.size": "size", "needs.cpus": "cpus", "needs.memory_gb": "memory_gb", "needs.volumes": "volumes" };

/** GET /computers/providers for a tool's arguments: its needs as the query's parameters, volumes (computers_start's map)
 *  as volumes=true when it names one. */
export function providersCall(args: Json): Call {
  if (args.live !== undefined && typeof args.live !== "boolean") throw new ArgumentError("live", "wrong_type", "live is true or false");
  const gpu = gpuOf(args);
  const volumes = args.volumes;
  if (volumes !== undefined && !(isObject(volumes) && Object.values(volumes).every((name) => typeof name === "string"))) throw new ArgumentError("volumes", "wrong_type", `volumes is computers_start's map of named volumes by path, {"/data": "my-cache"}: only providers that keep named volumes are listed`);
  return { method: "GET", path: "/computers/providers", query: { ...(args.live === undefined ? {} : { live: String(args.live) }), ...pick(args, ["kind", "prefer", "region", "image", "isolation", ...SIZE_ARGS]), ...(gpu ? { gpu_type: gpu.type ?? "", gpu_count: gpu.count ?? "" } : {}), ...(isObject(volumes) && Object.keys(volumes).length ? { volumes: "true" } : {}) } };
}

/** POST /computers/held for a tool's arguments: its needs under `needs`, its minutes as `hold_minutes`, its max_seconds
 *  as `limits.max_seconds`, its idempotency_key as the Idempotency-Key. It waits until the computer is up. */
export function startCall(args: Json): Call {
  const gpu = Array.isArray(args.gpu) ? args.gpu.map((one) => gpuOf({ gpu: one })) : gpuOf(args);
  const needs = { ...(gpu ? { gpu } : {}), ...pick(args, ["image", "isolation", ...SIZE_ARGS, "volumes"]) };
  const headers = keyHeader(args, MAX_KEY);
  return {
    method: "POST", path: "/computers/held",
    body: {
      ...pick(args, ["kind", "provider", "prefer", "region", "name", "max_cost_usd"]), ...(Object.keys(needs).length ? { needs } : {}), ...(args.minutes === undefined ? {} : { hold_minutes: args.minutes }),
      ...(args.max_seconds === undefined ? {} : { limits: { max_seconds: args.max_seconds } }),
    },
    ...(Object.keys(headers).length ? { headers } : {}),
  };
}

/** What a start still on its way says to do next. */
const startNext = (key: string): string =>
  `It is still starting. Call computers_start again with the same arguments and idempotency_key "${key}": that moves this same start on, starts no second computer, and answers the computer once it is up; use the id that answer gives (when a provider after this one gave it, the computer's id is that provider's run). computers_list lists it meanwhile, state "starting", under this id; only a call like this one moves it on.`;

/** computers_start: POST /computers/held, answered within timing.startMs. A start that outlives startMs less one step's
 *  time goes on as it was (its walk steps to its end), and the tool answers where it is: a retry under its key with wait
 *  false (one step, the HTTP 202), `starting` with its id and key, or the computer when it just came up. */
async function startRun(args: Json, context: Context): Promise<Json> {
  const timing = context.timing ?? MCP_TIMING;
  const given = withKey(args);
  const key = String(given.idempotency_key);
  const start = startCall(given);
  const asStart = (answer: Answered) => answeredAs(answer, START_NAMES);
  const answered = await within(context.call(start).then((answer) => ({ answer })), Math.max(0, timing.startMs - timing.stepMs), () => undefined);
  if (answered) {
    // No provider could: the ones with no keys here are one `unconfigured` list, as computers_providers says them.
    const refused = answered.answer.status === 409 && !answered.answer.tooBig ? json(answered.answer) : undefined;
    const error = isObject(refused?.error) ? refused.error : undefined;
    if (refused && error && isObject(error.details) && Array.isArray(error.details.skipped)) return ownResult({ ...refused, error: { ...error, details: collapsed(error.details, await unconfiguredOf(context)) } }, true);
    return asStart(answered.answer);
  }
  const where = await context.call({ ...start, body: { ...(start.body as Json), wait: false } });
  if (where.status !== 202 || where.tooBig) return asStart(where);
  const body = json(where);
  if (declaresTasks(context.client)) return { resultType: "task", ...startTask(String(body.id)) };
  // A spec's image not built yet on the provider trying now (its id null): the build is what it waits on.
  const building = isObject(body.image) && body.image.id === null ? `Its image is being built FROM ${String(body.image.ref)} on ${String(body.provider)}: a first build takes minutes, a spec built before none. ` : "";
  return ownResult({ ...body, idempotency_key: key, next: `${building}${startNext(key)}` });
}

/** A start is identified by its first run, even if a later provider supplies the computer. Its UUIDv7 keeps
 *  createdAt stable across retries and requests served by different processes. */
function startTask(first: string): Json {
  if (!UUIDV7.test(first)) throw notFound(`start:${first}`);
  return {
    taskId: `start:${first}`, status: "working", createdAt: new Date(uuidv7Ms(first)).toISOString(),
    lastUpdatedAt: new Date().toISOString(), ttlMs: null, pollIntervalMs: TASK_POLL_MS,
  };
}

/** GET advances the same start one step. Once up, project the read back to the answer a keyed retry gives.
 *  A failed start is a tool error, as a failed run is (mcp-tasks.ts), never a JSON-RPC failure. */
async function readStart(first: string, context: Context): Promise<Json> {
  const task = startTask(first);
  const answer = await context.call({ method: "GET", path: `/computers/held/${id(first)}` });
  if (answer.status === 404) throw notFound(`start:${first}`);
  if (answer.tooBig || answer.status >= 500 || answer.status === 429) throw new TaskError(INTERNAL, routeWords(answer));
  if (answer.status >= 400) return { ...task, status: "completed", result: answeredAs(answer, START_NAMES) };
  const body = json(answer);
  if (answer.status === 202) return { ...task, statusMessage: `Starting on ${String(body.provider)}.` };
  if (body.state === "ended") throw gone(`start:${first}`, "the computer was let go");
  if (!Array.isArray(body.tried)) throw notFound(`start:${first}`);
  const up = without(body, ["state", "run_status", "ended_by"]);
  return { ...task, status: "completed", result: ownResult({ ...up, why: "replayed" }) };
}

export const START_TASKS: TaskKind = {
  get: readStart,
  async update(first, _responses, context) {
    // A start never requests input.
    await readStart(first, context);
  },
  async cancel(first, context) {
    if ((await readStart(first, context)).status !== "working") return;
    const answer = await context.call({ method: "DELETE", path: `/computers/held/${id(first)}` });
    if (answer.status === 404) throw notFound(`start:${first}`);
    if (answer.status >= 400) throw new TaskError(INTERNAL, routeWords(answer));
  },
};

/** The starts that may still be on their way (computers_start's walks): each one's first run's id and its last attempt's,
 *  for each within its deadline (windowsOf from its first attempt's create) whose last attempt has not ended, or failed with
 *  a provider left to try; from the held computers' runs, by their labels. Past the deadline with no computer up, every
 *  read of the walk ends it (computers-held.ts stepOf), so it is not on its way: so too a walk whose next attempt's create
 *  was refused, its runs a failed attempt with a provider left, which only the deadline tells from one between steps. */
async function startsOnTheirWay(context: Context): Promise<{ first: string; last: string; provider: string | null; name: string | null; maxSeconds: number | null; expiresAt: number | null; createdAt: string | undefined }[]> {
  const walks = new Map<string, { plan: string[]; last: Json; attempts: number; createdAt?: string; walkMs: number; name: string | null; maxSeconds: number | null }>();
  // GET /runs pages by offset: a start made between two pages pushes the last row of one onto the next, so a run is
  // counted once by its id.
  const seen = new Set<unknown>();
  let cursor: string | undefined;
  do {
    const answer = await context.call({ method: "GET", path: "/runs", query: { label: `${COMPUTER_LABEL.key}:${COMPUTER_LABEL.value}`, limit: 100, ...(cursor ? { cursor } : {}) } });
    if (answer.status >= 400 || answer.tooBig) return [];
    const page = json(answer);
    for (const run of Array.isArray(page.runs) ? page.runs : []) {
      const labels = isObject(run) && isObject(run.labels) ? run.labels : {};
      const first = labels[WALK.first];
      if (typeof first !== "string" || !isObject(run) || seen.has(run.run_id)) continue;
      seen.add(run.run_id);
      const walk = walks.get(first) ?? { plan: String(labels[WALK.plan] ?? "").split(" ").filter(Boolean), last: run, attempts: 0, walkMs: windowsOf(labels).walkMs, name: typeof labels[JOB.name] === "string" ? (labels[JOB.name] as string) : null, maxSeconds: maxSecondsOf(labels) ?? null };
      walk.attempts += 1;
      if (run.run_id === first) walk.createdAt = String(run.created_at ?? "");
      if (String(run.created_at ?? "") > String(walk.last.created_at ?? "")) walk.last = run;
      walks.set(first, walk);
    }
    cursor = typeof page.next_cursor === "string" ? page.next_cursor : undefined;
  } while (cursor);
  // The provider it is on: its last attempt's; once that failed with one left, the next one's, which a step makes.
  const now = Date.now();
  return [...walks]
    .filter(([, walk]) => !(now - Date.parse(walk.createdAt ?? "") > walk.walkMs))
    // Past its max_seconds (from its start: its first run id's time) with no computer up, every read of it ends it too.
    .map(([first, walk]) => ({ first, walk, expiresAt: walk.maxSeconds === null ? null : uuidv7Ms(first) + walk.maxSeconds * 1000 }))
    .filter(({ expiresAt }) => expiresAt === null || now < expiresAt)
    .filter(({ walk }) => !ended(walk.last.status) || (walk.last.status === "failed" && walk.attempts < walk.plan.length))
    .map(({ first, walk, expiresAt }) => ({ first, expiresAt, last: String(walk.last.run_id), provider: walk.plan[ended(walk.last.status) ? walk.attempts : walk.attempts - 1] ?? null, name: walk.name, maxSeconds: walk.maxSeconds, createdAt: walk.createdAt }));
}

/** computers_list: the held computers (GET /computers/held), and each start still on its way, listed `starting` under
 *  its id (its first run's: the id computers_start answered) with the provider it is on, as its runs are stored. It only
 *  reads: no step is made, so it starts no provider's attempt; a keyed computers_start retry, or the start's own walk,
 *  moves a start on. A start whose attempt is up is listed as GET /computers/held lists it. */
async function listRun(args: Json, context: Context): Promise<Json> {
  const name = typeof args.name === "string" ? args.name : undefined;
  const held = await context.call({ method: "GET", path: "/computers/held", ...(name === undefined ? {} : { query: { name } }) });
  if (held.status >= 400 || held.tooBig) return resultOf(held);
  const computers = (json(held).computers as Json[] | undefined) ?? [];
  const active = new Set(computers.filter((one) => one.state !== "ended").map((one) => one.id));
  const starting = (await startsOnTheirWay(context)).filter(({ last, name: named }) => !active.has(last) && (name === undefined || named === name));
  // A start on its way says what a computer up says of its job: its name and limits, its age from the start's first
  // create, and no GPU-seconds yet (no computer of it is held).
  const now = Date.now();
  const ageOf = (createdAt: string | undefined): number | null => {
    const made = Date.parse(createdAt ?? "");
    return Number.isFinite(made) ? Math.max(0, Math.floor((now - made) / 1000)) : null;
  };
  return ownResult({
    computers: [
      ...computers,
      ...starting.map(({ first, provider, name: named, maxSeconds, expiresAt, createdAt }) => ({ id: first, provider, state: "starting", name: named, limits: maxSeconds === null ? null : { max_seconds: maxSeconds }, expires_at: expiresAt === null ? null : new Date(expiresAt).toISOString(), age_s: ageOf(createdAt), gpu: null, size: null, size_text: null, gpu_seconds: 0 })),
    ],
  });
}

/** computers_call's params as sent: an exec.run with no timeoutMs gets EXEC_MS, and one over it is refused; a
 *  process.wait's timeoutMs over EXEC_MS is capped there, `note` saying so; an input.actions batch that takes more than
 *  EXEC_MS by the drivers' count (batchMs: its durations, and theirs where it names none), and a ui.act whose steps,
 *  settle and expect do (actBudget), are refused: an act is never cut short partway, its steps having changed the
 *  screen. Each refusal names params.<field>, and nothing is sent. */
function cappedParams(method: string, given: Json | undefined): { params: Json | undefined; note?: string } {
  const over = (ms: unknown): ms is number => typeof ms === "number" && ms > EXEC_MS;
  if (method === "exec.run") {
    if (given?.timeoutMs === undefined) return { params: { ...given, timeoutMs: EXEC_MS } };
    if (over(given.timeoutMs)) throw new ArgumentError("params.timeoutMs", "out_of_range", `exec.run waits ${EXEC_MS} ms at most here (a client such as Claude Code cuts a tool call that answers nothing for 60 s), and a command still running then is killed: run a longer command with computers_exec, which starts it in the background, and wait for it with process.wait`);
    return { params: given };
  }
  if (method === "process.wait" && over(given?.timeoutMs)) {
    return { params: { ...given, timeoutMs: EXEC_MS }, note: `timeoutMs was capped at ${EXEC_MS} (a client such as Claude Code cuts a tool call that answers nothing for 60 s); the process is not stopped: while running is true, call process.wait again` };
  }
  if (method === "input.actions") {
    const takes = batchMs(given?.actions);
    if (takes > EXEC_MS) {
      const { long_press, swipe, pinch } = DEFAULT_ACTION_MS;
      throw new ArgumentError("params.actions", "too_long", `the batch takes ${takes} ms, more than the ${EXEC_MS} ms a call here waits (a client such as Claude Code cuts a tool call that answers nothing for 60 s): its waits, holds and the ms its actions name, and where ms is left out the computer's own (a long_press ${long_press} ms, a swipe ${swipe}, a pinch ${pinch}), plus ${TAP_GAP_MS} ms in a double tap and ${KEY_SETTLE_MS} ms before an action that follows a key. Nothing was sent: split it into batches of ${EXEC_MS} ms or less`);
    }
  }
  if (method === "ui.act") {
    const budget = actBudget(given);
    if (budget.total > EXEC_MS) {
      const words = `ui.act runs its steps, settles and then waits for its expect, one after the other: here ${budget.words}, ${budget.total} ms in all, more than the ${EXEC_MS} ms a call here waits (a client such as Claude Code cuts a tool call that answers nothing for 60 s). Nothing was sent`;
      if (budget.steps + budget.settle > EXEC_MS) throw new ArgumentError("params.steps", "too_long", `${words}: split the steps into acts whose steps take ${EXEC_MS - budget.settle} ms or less`);
      const rest = EXEC_MS - settleMs([], budget.window);
      throw new ArgumentError("params.expect.timeoutMs", "too_long", `${words}: give expect.timeoutMs ${Math.max(0, EXEC_MS - budget.steps - budget.settle)} or less (it is ${DEFAULT_EXPECT_MS} when left out), then act again with steps [] and the expect (timeoutMs ${rest} or less) to wait for the rest`);
    }
  }
  // Its own entries only: a method named for an inherited property (toString, __proto__) is no read.
  const most = Object.hasOwn(READ_MOST, method) ? READ_MOST[method] : undefined;
  if (most) {
    const [field, bytes] = most;
    const asked = given?.[field];
    if (asked === undefined || asked === null || (typeof asked === "number" && asked > bytes)) return { params: { ...given, [field]: bytes } };
  }
  return { params: given };
}

/** What computers_call asks a pageable read for at most, the field it names and the bytes: a files.read or process.read
 *  of more than MAX_TEXT bytes can never fit an answer (each byte is one character at least), so fittedRead keeps what
 *  fits of at most that; a tar.pull.read cannot read its bytes again, so it asks for no more than its base64 fits. */
const READ_MOST: Record<string, [field: string, bytes: number]> = {
  "files.read": ["length", MAX_TEXT],
  "process.read": ["maxBytes", MAX_TEXT],
  "tar.pull.read": ["maxBytes", Math.floor((MAX_TEXT - JSON.stringify({ ok: true, value: { data: "", eof: false } }).length) / 4) * 3],
};

/** How long a phone's ui.act settles after its steps, at most (UiDriver.java): it reads one final view, settling its
 *  window (MAX_SETTLE_MS) and, for a window expect, the app's main window too (MAX_SETTLE_MS more); a verified set holds
 *  SET_HOLD_MS and reads that view again; and with no window expect it first waits for the window of an app that came
 *  in front (MAX_SETTLE_MS, follow). */
function settleMs(steps: readonly Json[], window: boolean): number {
  const set = steps.some((one) => "set" in one);
  const final = window ? 2 * MAX_SETTLE_MS : MAX_SETTLE_MS;
  return (window ? 0 : MAX_SETTLE_MS) + (set ? 2 * final + SET_HOLD_MS : final);
}

/** How long a ui.act may take, its parts one after the other: what its steps hold a phone for (actStepsMs: each step's
 *  wait for a sign, its drags' ms, and in the foreground its right clicks, a click's tap gaps, a typed field's focus and
 *  its scrolls' swipes), its settle after them (settleMs), and its expect's timeoutMs (DEFAULT_EXPECT_MS when left out). */
function actBudget(given: Json | undefined): { steps: number; settle: number; expect: number; total: number; window: boolean; words: string } {
  const steps = Array.isArray(given?.steps) ? given.steps.filter(isObject) : [];
  const held = actStepsMs(steps, given?.foreground === true);
  const expect = isObject(given?.expect) ? given.expect : undefined;
  const window = isObject(expect?.window);
  const settle = settleMs(steps, window);
  const wait = expect === undefined ? 0 : typeof expect.timeoutMs === "number" ? expect.timeoutMs : DEFAULT_EXPECT_MS;
  const said = expect === undefined ? "no expect" : `expect ${wait} ms${typeof expect.timeoutMs === "number" ? "" : " (its default)"}`;
  return { steps: held, settle, expect: wait, total: held + settle + wait, window, words: `steps ${held} ms (each step up to ${UI_SIGN_MS} for a sign it landed; a drag ${DEFAULT_DRAG_MS} when it names no ms; with foreground a right click ${UI_RIGHT_CLICK_MS}, ${UI_CLICK_GAP_MS} between a click's taps, ${UI_TYPE_FOCUS_MS} for a field typed into to take the focus, a scroll its larger of dx and dy in ms, ${DEFAULT_DRAG_MS} at least, plus ${UI_SCROLL_GAP_MS}), settling up to ${settle} ms (${MAX_SETTLE_MS} for each window it reads, and for a set ${SET_HOLD_MS} and the reads again), ${said}` };
}

/** An exec.run's answer, said when its timeoutMs stopped the command: what was killed, and where longer work goes. */
function stoppedNote(value: unknown, timeoutMs: number): string | undefined {
  if (!isObject(value) || value.timedOut !== true) return undefined;
  return `The command was stopped at ${Math.round(timeoutMs / 1000)} s, its timeoutMs (${EXEC_MS} when left out, and at most, here): it and every process it started were sent SIGTERM, then SIGKILL ${KILL_GRACE_S} s later. Run a command that takes longer with computers_exec: it starts it in the background, and the computer stays held while it runs.`;
}

/** Base64 fields of a call's answer as text, where every one of them is UTF-8: exec.run's stdout and stderr, a read's
 *  data. `encoding` says which they are. A leading byte order mark is kept: it is one of the bytes. */
function decoded(value: Json): Json {
  const fields = ["stdout", "stderr", "data"].filter((key) => typeof value[key] === "string");
  if (fields.length === 0) return value;
  const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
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

/** A files.read or process.read answer over MAX_TEXT as the longest start of its bytes whose answer fits, as text where
 *  they are UTF-8 (cut on a character, so it stays text; a character the read ended inside goes to the next read) and
 *  base64 otherwise, with eof (process.read: exited) false, nextOffset after the bytes kept, and a note naming both.
 *  Its bytes are read from the computer's base64, not from decoded's text, which drops a leading byte order mark.
 *  undefined when the answer is not a read this can page. */
function fittedRead(method: string, body: Json, params: Json | undefined): Json | undefined {
  const value = body.value as Json;
  if (typeof value.data !== "string" || !BASE64.test(value.data)) return undefined;
  let raw = Buffer.from(value.data, "base64");
  const start = method === "files.read" ? (params?.offset ?? 0) : value.nextOffset;
  if (!Number.isSafeInteger(start)) return undefined;
  // process.read's bytes end at its nextOffset (they start later than asked when its ring dropped some).
  const offset = method === "files.read" ? (start as number) : (start as number) - raw.length;
  let text = false;
  try {
    raw = Buffer.from(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw, { stream: true }), "utf8");
    text = true;
  } catch {}
  const answer = (kept: number): Json => {
    const part = raw.subarray(0, kept);
    const shown = { data: part.toString(text ? "utf8" : "base64"), encoding: text ? "utf8" : "base64", [method === "files.read" ? "eof" : "exited"]: false, nextOffset: offset + kept };
    return { ...body, value: { ...value, ...shown }, note: `capped at ${kept} bytes so the answer fits ${MAX_TEXT >> 10} KiB whole: read on from offset ${offset + kept}` };
  };
  // The most bytes, `kept` or fewer, that end on a character when the read is text.
  const whole = (kept: number): number => {
    while (text && kept > 0 && kept < raw.length && (raw[kept]! & 0xc0) === 0x80) kept -= 1;
    return kept;
  };
  const fits = (kept: number): boolean => Buffer.byteLength(JSON.stringify(answer(whole(kept)))) <= MAX_TEXT;
  let [low, high] = [0, raw.length];
  while (low < high) {
    const middle = Math.floor((low + high + 1) / 2);
    [low, high] = fits(middle) ? [middle, high] : [low, middle - 1];
  }
  const kept = whole(low);
  return kept > 0 && fits(kept) ? answer(kept) : undefined;
}

/** A computer call's answer as a tool's result: a screen shot as an image, output as text where it is UTF-8, a
 *  files.read or process.read over MAX_TEXT as fewer bytes whole (fittedRead), and any other text cut at MAX_TEXT,
 *  saying so. The text's size is its JSON as JSON.stringify writes it: UTF-8 as it is, a control character escaped. */
function callResult(method: string, body: Json, params?: Json): Json {
  const value = isObject(body.value) ? body.value : undefined;
  const failed = method === "input.actions" && value && isObject(value.failed) ? value.failed : undefined;
  const refused = body.ok === false || failed !== undefined;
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
  if (Buffer.byteLength(whole) <= MAX_TEXT) {
    if (!failed) return ownResult(answer, refused);
    const text = `input.actions failed at index ${failed.index} (${failed.kind}): ${failed.message}. Actions done: ${value?.done}.`;
    return { content: [{ type: "text", text }], structuredContent: body, isError: true };
  }
  const fitted = !refused && value && ["files.read", "process.read"].includes(method) ? fittedRead(method, body, params) : undefined;
  if (fitted) return ownResult(fitted);
  const cut =Buffer.from(whole).subarray(0, MAX_TEXT).toString("utf8");
  const text = `${cut}\n\n[cut at ${MAX_TEXT >> 10} KiB of ${Buffer.byteLength(whole)} bytes: write long output to a file and read it in parts (files.read with offset and length), or run it with process.start and read it with process.read]`;
  return { content: [{ type: "text", text }], structuredContent: { truncated: true, text }, ...(refused ? { isError: true } : {}) };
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

// A command in the background as a task (computers_exec): `exec:<computer id>:<process id>`. The process is read on the
// computer through POST /computers/held/{id}/call with the caller's token, by computer-exec.ts: working while it runs,
// its output's ends as statusMessage; completed with its exit and the last EXEC_TAIL bytes of each stream once it ends.
// tasks/cancel kills it (process.signal KILL); a process killed reads completed, its signal saying so (the extension's
// cancel need not end in cancelled). Each read is a call of the computer, so a client that follows the task keeps it
// held. Once the computer is let go, the task reads the end its release kept (GET /computers/held/{id}/exec/{process},
// computers-held.ts keepEnds) for a day, completed as it read before; with none kept, it is over (-32602).

/** How often a client polls a computer task. */
const TASK_POLL_MS = 5_000;

/** The route's words in a refusal it answered. */
const routeWords = (answer: { bytes: Buffer }): string => {
  try {
    const error = (JSON.parse(answer.bytes.toString("utf8")) as { error?: { message?: unknown } }).error;
    return String(error?.message ?? "no message");
  } catch {
    return "no message";
  }
};

/** Protocol calls on held computer `computerId` (POST /computers/held/{id}/call), with the caller's token: a computer or
 *  a process it does not have is not_found; a computer let go is gone; any other refusal failed. */
const processCall = (context: Context, computerId: string): ProcessCall => async (method, params) => {
  const answer = await context.call(callOf(computerId, { method, params }));
  if (answer.status === 404) throw new ExecError("not_found", routeWords(answer));
  if (answer.status === 409) throw new ExecError("gone", `its computer was let go (${routeWords(answer)})`);
  if (answer.status >= 400 || answer.tooBig) throw new ExecError("failed", `${method} on ${computerId}: ${routeWords(answer)}`);
  const body = json(answer);
  const error = isObject(body.error) ? body.error : {};
  if (body.ok === false && error.code === "not_found") throw new ExecError("not_found", String(error.message ?? ""));
  if (body.ok === false) throw new ExecError("failed", `${method} on ${computerId}: ${String(error.code ?? "refused")}: ${String(error.message ?? "")}`);
  return isObject(body.value) ? body.value : {};
};

/** `work`, its ExecError said as task `taskId`'s: not found, over, or the task's error. */
async function asTask<T>(taskId: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof ExecError)) throw error;
    if (error.kind === "not_found") throw notFound(taskId);
    if (error.kind === "gone") throw gone(taskId, error.message);
    throw new TaskError(INTERNAL, error.message);
  }
}

/** An exec task's id parts: the task id, the computer's id and the process's. */
function execParts(rest: string): [string, string, string] {
  const at = rest.indexOf(":");
  if (at <= 0 || at === rest.length - 1) throw notFound(`exec:${rest}`);
  return [`exec:${rest}`, rest.slice(0, at), rest.slice(at + 1)];
}

/** An ended exec's result when its end was never read: its computer's hold let the computer go at its cap or idle
 *  minutes before the read came back, and the computer's delete killed it. No exit and no output is known: its streams
 *  are said unknown (`unread`, the note), never as empty output. */
function unreadValue(processId: string, endedBy: string | null): Json {
  return {
    process: processId, exitCode: null, signal: null, ended_by: endedBy, unread: true, stdout: "", stderr: "", stdout_bytes: null, stderr_bytes: null, encoding: "utf8",
    note: `its output is unknown: its end could not be read before its computer was let go (${endedBy ?? "let go"}), which killed it; stdout and stderr are not what it wrote`,
  };
}

/** An ended exec's result: its exit, and each stream's last bytes (EXEC_TAIL at most), as text when both streams' are
 *  UTF-8 from their first whole character, else as base64 of the bytes as they are, each one kept. A tail is cut further
 *  from its start, the longest first, until the answer fits MAX_TEXT whole (base64 and JSON escapes grow it), and the
 *  note names the first byte shown of each stream not shown whole. `endedBy`: how it ended, as its kept end says
 *  (itself, or its computer's release). */
function endedValue(read: ExecRead, processId: string, endedBy: string | null): Json {
  const names = ["stdout", "stderr"] as const;
  const asText = names.every((name) => textOf(read[name]) !== undefined);
  // The last `keep` bytes of a stream's tail, as text from its first whole character.
  const shownOf = (stream: StreamTail, keep: number): { from: number; bytes: Buffer } => {
    const start = stream.tail.length - Math.min(keep, stream.tail.length);
    const bytes = stream.tail.subarray(start);
    const at = asText ? splitAt(bytes, stream.from + start) : 0;
    return { from: stream.from + start + at, bytes: bytes.subarray(at) };
  };
  const keep = { stdout: read.stdout.tail.length, stderr: read.stderr.tail.length };
  for (;;) {
    const shown = { stdout: shownOf(read.stdout, keep.stdout), stderr: shownOf(read.stderr, keep.stderr) };
    const field = (name: (typeof names)[number]) => shown[name].bytes.toString(asText ? "utf8" : "base64");
    const left = names.filter((name) => shown[name].from > 0);
    const value = {
      process: processId, exitCode: read.exitCode, signal: read.signal, ended_by: endedBy,
      stdout: field("stdout"), stderr: field("stderr"), stdout_bytes: read.stdout.size, stderr_bytes: read.stderr.size, encoding: asText ? "utf8" : "base64",
      ...(left.length ? { note: `${left.map((name) => `${name} shown from byte ${shown[name].from} of ${read[name].size}`).join(" and ")}: read the rest with computers_call process.read {id: "${processId}", stream, offset}` } : {}),
    };
    const over = Buffer.byteLength(JSON.stringify({ ok: true, value })) - MAX_TEXT;
    if (over <= 0) return value;
    // The longest as it is written gives up bytes in proportion to what each of its bytes costs written, with room for
    // the note's longer numbers.
    const longest = names.reduce((a, b) => (JSON.stringify(value[a]).length >= JSON.stringify(value[b]).length ? a : b));
    const written = JSON.stringify(value[longest]).length;
    const bytes = shown[longest].bytes.length;
    if (bytes === 0) return value;
    keep[longest] = Math.max(0, bytes - Math.ceil(((over + 64) * bytes) / written));
  }
}

/** An ended process's end as GET /computers/held/{id}/exec/{process_id} answers it: kept (by its computer's release, or
 *  by this read, which keeps the end of one exec started), how it ended (ended_by) and until when it is read
 *  (kept_until). `missing` when the route has no end of it (its 404); any other answer is the read's failure, failed. */
type KeptEnd = { read: ExecRead; endedBy: string | null; keptUntil: number | null; unread?: true };
async function keptRead(context: Context, computerId: string, processId: string, missing: ExecError): Promise<KeptEnd> {
  const answer = await context.call({ method: "GET", path: `/computers/held/${id(computerId)}/exec/${id(processId)}` });
  if (answer.status === 404) throw missing;
  const body = answer.status === 200 && !answer.tooBig ? json(answer) : undefined;
  if (!body || body.running !== false) throw new ExecError("failed", `the end of process ${processId} on ${computerId} was not read: ${body ? "the route reads it running" : routeWords(answer)}`);
  const stream = (one: unknown): StreamTail => {
    const read = isObject(one as Json) ? (one as Json) : {};
    return { size: Number(read.size ?? 0), from: Number(read.from ?? 0), tail: Buffer.from(String(read.data ?? ""), "base64") };
  };
  return {
    read: {
      id: processId, argv: Array.isArray(body.argv) ? body.argv.map(String) : [], startedAt: Number(body.started_at), endedAt: typeof body.ended_at === "number" ? body.ended_at : null,
      running: false, exitCode: typeof body.exit_code === "number" ? body.exit_code : null, signal: typeof body.signal === "string" ? body.signal : null,
      stdout: stream(body.stdout), stderr: stream(body.stderr),
    },
    endedBy: typeof body.ended_by === "string" ? body.ended_by : null,
    keptUntil: typeof body.kept_until === "number" ? body.kept_until : null,
    // Its computer's hold could not read its end before it let the computer go (computer-exec.ts unreadEnd).
    ...(body.unread === true ? { unread: true as const } : {}),
  };
}

/** The `exec:` kind of task (mcp.ts gives it to the Tasks extension). */
export const EXEC_TASKS: TaskKind = {
  async get(rest, context) {
    const [taskId, computerId, processId] = execParts(rest);
    // Running: read on the computer. Ended: its end as the route keeps it (read there, which keeps it for a day), so it
    // says how it ended and how long it is kept. Its computer let go, or the process no longer on it (its daemon drops
    // the oldest ended ones once its table is full): the end kept, else over, or not found.
    const end = await asTask(taskId, async () => {
      let live: ExecRead;
      try {
        live = await readExec(processCall(context, computerId), processId);
      } catch (error) {
        if (error instanceof ExecError && (error.kind === "gone" || error.kind === "not_found")) return keptRead(context, computerId, processId, error);
        throw error;
      }
      if (live.running) return live;
      // The route has no end of it when the computer dropped it since this read (a full process table, a new start):
      // the end read here is answered, as the route answers one it read and kept none of.
      const missing = new ExecError("not_found", `process ${processId} on ${computerId} ended, and no end of it is kept`);
      return keptRead(context, computerId, processId, missing).catch((error: unknown): KeptEnd => {
        if (error !== missing) throw error;
        return { read: live, endedBy: "itself", keptUntil: null };
      });
    });
    const read = "read" in end ? end.read : end;
    // ttlMs counts from the task's creation (its start), as the extension's Task says: to when its kept end goes. While
    // it runs it is kept as long as its computer is held, so it has none yet.
    const ttlMs = "read" in end && end.keptUntil !== null ? end.keptUntil - read.startedAt : null;
    const task = { taskId, createdAt: new Date(read.startedAt).toISOString(), lastUpdatedAt: new Date(read.endedAt ?? Date.now()).toISOString(), ttlMs, pollIntervalMs: TASK_POLL_MS };
    if (!("read" in end)) {
      // A running stream's end may be a character still being written: shown as near as it reads.
      const said = (name: string, stream: StreamTail) => (stream.size === 0 ? `no ${name}` : `${name} (${stream.size} bytes) ends: ${(textOf(stream) ?? new TextDecoder().decode(stream.tail)).trim()}`);
      return { ...task, status: "working", statusMessage: `Running for ${Math.round((Date.now() - read.startedAt) / 1000)} s: ${read.argv.join(" ")}. ${said("stdout", read.stdout)}. ${said("stderr", read.stderr)}.` };
    }
    return { ...task, status: "completed", result: ownResult({ ok: true, value: end.unread ? unreadValue(processId, end.endedBy) : endedValue(read, processId, end.endedBy) }) };
  },
  // A process takes no input here: a response is to no request of its, and is ignored.
  async update(rest, _responses, context) {
    const [taskId, computerId, processId] = execParts(rest);
    await asTask(taskId, () => processOf(processCall(context, computerId), processId));
  },
  async cancel(rest, context) {
    const [taskId, computerId, processId] = execParts(rest);
    await asTask(taskId, () => killExec(processCall(context, computerId), processId));
  },
};

/** How a client without tasks follows process `processId` on computer `computerId`: computers_exec's plain answer. */
const execPoll = (computerId: string, processId: string): string =>
  `It runs in the background, and the computer stays held while it does. Wait for its end with computers_call {id: "${computerId}", method: "process.wait", params: {id: "${processId}", timeoutMs: ${WAIT_MS}}}, again while it answers running: true; exitCode and signal once it ended. Keep timeoutMs under your client's cut for a tool call that answers nothing meanwhile (Claude Code's is 60 s unless MCP_TOOL_TIMEOUT raises it). Read its output with process.read {id: "${processId}", stream: "stdout" or "stderr", offset} from offset 0, then each answer's nextOffset. Stop it with process.signal {id: "${processId}", signal: "TERM" or "KILL"}.`;

/** Downloads a push's archive from `url`: https only, from a public host (pi-browser's guard: no private address, at
 *  every redirect too), up to MAX_PUSH_BYTES. */
export type Download = (url: string, signal: AbortSignal | undefined) => Promise<Uint8Array>;
const publicArchive: Download = async (url, signal) => {
  const { publicDownload } = await import("@parcha/pi-browser");
  const file = await publicDownload(url, { httpsOnly: true, maxBytes: MAX_PUSH_BYTES, ...(signal ? { signal } : {}) });
  if (!file.bytes) throw new ArgumentError("url", "wrong_type", `url answered ${file.status}, not the archive`);
  return file.bytes;
};

/** computers_push's archive: tar_base64's bytes, or url's downloaded (one of the two). A download that failed as a read
 *  to make again (pi-browser's BrowserFailureError, retryable: the archive cut on its way) is not the archive's fault:
 *  it comes back as the tool's answer (`again`), unavailable and retryable, with `requestId`. Any other failure is a
 *  refusal on url. */
async function archiveOf(args: Json, download: Download, signal: AbortSignal | undefined, requestId: string): Promise<Buffer | { again: Json }> {
  const { tar_base64: given, url } = args;
  if ((given === undefined) === (url === undefined)) throw new ArgumentError(given === undefined ? "tar_base64" : "url", given === undefined ? "missing" : "wrong_type", "give the archive as tar_base64 or as url, one of the two");
  if (given !== undefined) {
    if (typeof given !== "string" || given === "" || !/^[A-Za-z0-9+/]*={0,2}$/.test(given)) throw new ArgumentError("tar_base64", "wrong_type", "tar_base64 is the archive's bytes in base64");
    return Buffer.from(given, "base64");
  }
  if (typeof url !== "string" || !url.startsWith("https://")) throw new ArgumentError("url", "wrong_type", "url is an https address");
  try {
    return Buffer.from(await download(url, signal));
  } catch (error) {
    if (error instanceof ArgumentError) throw error;
    const words = error instanceof Error ? error.message : String(error);
    const { BrowserFailureError } = await import("@parcha/pi-browser");
    if (error instanceof BrowserFailureError && error.failure.retryable === true) {
      return { again: ownResult({ error: { code: "unavailable", message: `the archive at ${url} was not downloaded: ${words}; call computers_push again`, retryable: true, request_id: requestId } }, true) };
    }
    throw new ArgumentError("url", "wrong_type", `the archive at url was not downloaded: ${words}`);
  }
}

/** The computer tools: each over its held computers' route, then computers_search and computers_code over those
 *  (mcp-code.ts). `download`: computers_push's url (a test's own). */
export function computerTools(download: Download = publicArchive): Tool[] {
  const calls = routeTools(download);
  return [...calls, ...codeTools(calls)];
}

/** The tools that are each a held computers' route: what a computers_code script calls as `computers.<name>`. */
function routeTools(download: Download): Tool[] {
  return [
    {
      name: "computers_providers", title: "Rank computer providers", annotations: READ,
      outputSchema: COMPUTER_OUTPUT.providers,
      description: "Ranks providers by kind and needs, with boot time, round trip, price, isolation, GPU types, images, sizes, ports and network mode. Before paying for a GPU, check access. In allow mode, network.hosts covers ports 80/443 only. Includes skip reasons and unconfigured providers. Set live to check current vendor capacity where supported.",
      docs: `With live: true, read available capacity where supported. Declared shapes and quotas say nothing about current supply. Which providers can give a computer of kind here, best first, and why each other one can't (GET /v2/computers/providers, ranked by measured boot time, round trip and price). A provider can when its keys (and its daemon or program) are here: the computer mounts nothing of this server, so a vendor's sandbox can on any server. With gpu, image, isolation or a size (a sandbox's or a desktop's: size by name, or cpus and memory_gb at least), only the providers that give them are picks; each other one is skipped saying why ("this provider offers no GPU", its GPU types, its isolation, its sizes). Each pick has its numbers (boot_ms, rtt_ms, usd_per_hour), where and when they were measured (measured_from, measured_at), how many days ago that was on this server's clock (age_days: shown only, it never reorders or removes a pick) and its last conformance pass (conformance_passed_at); unmeasured: true is a provider with no measurement, ranked after every measured one that passed. A provider measured with no conformance pass on record is offered last, demoted saying why (demoted); one whose last pass is more than ${MAX_AGE_DAYS} days before the table's newest measurement is skipped. And what it offers: isolation (container, gvisor, microvm, vm or machine; a GPU computer's where gpu is asked), gpu ({types, max}, the types by the vendor's own names, and images where a GPU computer starts from those alone; null for none) and images (the names image takes; empty: the kind's default alone); sizes, its catalog for a sandbox or a desktop ({range, types, gpus, unsized}: range, the CPUs and GB it sizes each computer in as asked; types, its named sizes {name, via, cpus, memory_gb, disk_gb?}; gpus, each GPU type {type, max, per_gpu} with what comes with one GPU where the provider fixes it, null where the range sizes it; unsized, why it takes no size asked; null for another kind) and size, the one this computer gets ({via, name?, cpus?, memory_gb?, disk_gb?}; null where none is known); ports, "provider_token" where computers_port opens a port of its computers through the provider's own tunnel, guarded by the provider's token, null for none. A provider whose keys this server has not saved is not among skipped but named in unconfigured. With kind, the answer is {kind, picks, skipped, unconfigured}; without it, {kinds: [...]}, one for each of ${HELD_KINDS.join(", ")}. Check access before paying for a GPU. Each pick shows its network mode. In allow mode, network.hosts covers ports 80/443 only. Held answers show the launch policy or unknown.`,
      inputSchema: { type: "object", properties: { live: { type: "boolean", description: "Check capacity where supported. A check reserves nothing." }, kind: KIND, prefer: PREFER, region: REGION, ...NEEDS, volumes: { ...VOLUMES, description: `Optional: the volumes you'll pass computers_start ({"/data": "my-cache"}); with one, only providers that keep named volumes are listed. Each pick's volumes says how, null for none.` } } },
      run: providersRun,
    },
    {
      name: "computers_start", title: "Start a computer", annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      outputSchema: COMPUTER_OUTPUT.start,
      description: `Check computers_providers before paying for a GPU. Starts a matching computer and returns its id and launch network. In allow mode, network.hosts covers ports 80/443 only. If still starting after ${MCP_TIMING.startMs / 1000} s, Tasks clients get a task. Others get {state: "starting", idempotency_key}. Call again with that key. Billing continues while held. Use computers_release when done.`,
      docs: `Gets a computer of kind and waits until it is up (each provider has its own start window, ${START_MS / 1000} s by default), then answers its id, for computers_call and computers_release, and what it got (image, the image it started from including a provider default, null if unknown; gpu, null for no GPU; size, its CPUs and memory where known; size_file, ${SIZE_FILE}, where its programs read that size as JSON, null for none) (POST /v2/computers/held). A start not up within ${MCP_TIMING.startMs / 1000} s (under the 60 s Claude Code cuts a silent tool call at) continues. A Tasks client polls tasks/get until the start completes with the computer or an isError result. Other clients get {id, state: "starting", idempotency_key, next}: call computers_start again with the same arguments and that idempotency_key (one is made when you give none) until it answers the computer, and use the id that answer gives (another provider's when the start fell back); computers_list lists it meanwhile. Say what it needs, not which vendor: gpu, image, isolation and a sandbox's or a desktop's size pick only among the providers that give them. A size is one of a pick's sizes by name (size), or CPUs and memory at least (cpus, memory_gb): a provider that sizes each computer as asked gives exactly that (beside gpu too), one with named sizes the smallest that holds it, and a GPU computer whose provider fixes its size has that size, a bigger ask skipping the provider. provider "auto" (default) takes computers_providers' picks in order: when one can't start a computer (at capacity, or its start fails), its run is let go and the next is tried, up to ${MAX_TRIES}; tried says what came of each. A named provider is tried alone, and refused in words when it can't give what is needed. idempotency_key: a retry with the same key (and the same arguments) answers the computer the first call got, its why "replayed", and starts none; once that computer is let go, it starts none either: use a new key. The computer is held by a run of this server's with no agent, billed while it is held, and no spend cap ends it (a run's cap stops it at a model request, and this run makes none): the server sets a maximum lifetime (default 24 hours). Use max_seconds to shorten it and release it when you are done. Every answer of it says its name, limits, expires_at, age_s and gpu_seconds (seconds alive times its GPUs: live while it is held, final once it is let go). It mounts nothing of this server on any provider, so any provider whose keys are here can give one (a vendor's sandbox, GPUs too, on a laptop's server as well): move files in and out with computers_call (files.write, files.read). It is let go on its own once no call came for minutes (default ${HOLD_MINUTES}) and no process you started on it with process.start still runs (nor ended within those minutes), so a long job started that way keeps it, up to the computer's lifetime. A refusal of the run itself (the token) is answered at once, with no other provider tried. Check computers_providers before paying for a GPU. Each pick shows its network mode. In allow mode, network.hosts covers ports 80/443 only. Held answers show the launch policy or unknown.`,
      inputSchema: {
        type: "object", required: ["kind"],
        properties: {
          kind: KIND,
          provider: { type: "string", description: "auto (default): the best provider here for what is needed; or a provider's id from computers_providers." },
          ...NEEDS,
          gpu: { oneOf: [GPU, { type: "array", minItems: 1, items: GPU }], description: "One GPU request or a nonempty list of {type, count} choices, in preference order. Tries providers for each choice before moving to the next." },
          image: START_IMAGE,
          volumes: VOLUMES,
          prefer: PREFER,
          region: REGION,
          minutes: { type: "integer", minimum: 1, maximum: HOLD_MAX_MINUTES, description: `Optional: how long the computer waits with no call, and no process you started with process.start running, before it is let go (default ${HOLD_MINUTES}).` },
          name: { type: "string", minLength: 1, maxLength: MAX_NAME, description: "Optional: a name of your own for the computer (a job's, a task's), shown on every answer of it and computers_list, which finds it by it." },
          max_seconds: { type: "integer", minimum: 1, maximum: MAX_SECONDS, description: "Optional. Request at most the server limit (default 86400 seconds). The computer ends at expires_at (ended_by \"expired\"). Running commands are killed and their ends kept (ended_by \"cap\")." },
          idempotency_key: { type: "string", minLength: 1, maxLength: MAX_KEY, description: "Optional: a key of yours for this start, kept a day; one is made (mcp-<uuid>) when you give none. A retry with the same key answers the same computer instead of starting another (POST /v2/computers/held's Idempotency-Key). An Idempotency-Key sent to POST /v2/runs never names one." },
        },
      },
      keyed: "that moves this same start on and never starts a second computer",
      run: startRun,
      late: () => "Read it with computers_list meanwhile.",
    },
    {
      name: "computers_call", title: "Call a computer", annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      outputSchema: COMPUTER_OUTPUT.call,
      description: `${CALL_GUIDANCE} exec.run {argv}, screen.shot. ${INPUT_ACTIONS} ui.observe {} ui.act {"steps":[{"press":"@e3"}]}. download.blender.org denied? network.hosts.`,
      docs: `${CALL_GUIDANCE} Sends the computer one protocol call (POST /v2/computers/held/{id}/call) and answers what it answered: {ok: true, value} or {ok: false, error}. Useful methods: exec.run {argv: ["sh", "-c", "..."], timeoutMs?} (its stdout and stderr as text when they are UTF-8; timeoutMs is ${EXEC_MS} when left out and at most ${EXEC_MS}, under the 60 s Claude Code cuts a silent tool call at; a command still running then is killed, SIGTERM then SIGKILL: run longer work with computers_exec); a desktop's programs open on its screen (exec.run and process.start get its DISPLAY unless params.env names one), and for one that stays open use process.start, since exec.run ends what it started; process.wait {id, timeoutMs} waits ${EXEC_MS} at most, capped there saying so (note); input.actions taking more than ${EXEC_MS} ms in all is refused (its waits and named ms, and where ms is left out the computer's own: a long_press ${DEFAULT_ACTION_MS.long_press} ms, a swipe ${DEFAULT_ACTION_MS.swipe}, a pinch ${DEFAULT_ACTION_MS.pinch}): split it. On a phone or desktop with UI support, ui.observe {} returns nodes with refs such as @e3. Use the refs you saw as in ui.act {"steps":[{"press":"@e3"},{"type":"text","into":"@e5"},{"scroll":"@e7","dy":300}]}. Each step names exactly one of press, set, perform, click, type, key, nav, scroll or drag. Positive dy shows content below. For points, pass the observed state alongside steps. Add foreground: true alongside steps when the action needs direct input (a phone tap, key or drag, for example). This can move focus or the pointer. A step with verified: false was sent but no change was seen. Check again with ui.observe or screen.shot. If a phone scroll did nothing, retry just that scroll once with foreground: true to swipe. ui.act runs its steps, settles (up to ${MAX_SETTLE_MS} ms for each window it reads: an app that came in front, its own, an expect's window; a set holds ${SET_HOLD_MS} ms and reads them again) and waits for its expect (${DEFAULT_EXPECT_MS} ms when timeoutMs is left out) one after the other, and one whose steps (each up to ${UI_SIGN_MS} ms for a sign it landed; with foreground ${UI_TYPE_FOCUS_MS} ms for a field typed into to take the focus; a drag ${DEFAULT_DRAG_MS} ms when ms is left out; with foreground a right click ${UI_RIGHT_CLICK_MS}, ${UI_CLICK_GAP_MS} between a click's taps, a scroll its larger of dx and dy in ms, ${DEFAULT_DRAG_MS} at least, plus ${UI_SCROLL_GAP_MS}), settle and expect add up to more than ${EXEC_MS} ms is refused with nothing sent: wait the rest in another act with steps []; files.read {path, offset?, length?}, files.write {path, data (base64)}, files.list {path}; process.start {argv} then process.read {id, stream: "stdout", offset} for long work; screen.shot {} on a desktop or a phone (answered as an image, its PNG read whole, up to ${MAX_SHOT_BYTES >> 20} MiB; for a bigger screen ask for a region [x, y, w, h]). ${INPUT_ACTIONS} Use {type:"tap",at:[x,y]} or {type:"swipe",path} on a phone. Android rejects the entire batch if it contains click, scroll or drag. Pass keys as an array of key names and path as at least two [x, y] points. If an action fails, check value.done before retrying. An answer over ${MAX_TEXT >> 10} KiB is cut, except a read's: files.read and process.read answer fewer bytes, whole, with nextOffset where to read on and a note saying so, and tar.pull.read reads fewer bytes; exec.run's output, a screen.watch frame and a long list are still cut, so write long output to a file and read it in parts, or use process.read. Each call keeps the computer held for its minutes again. If denied, name the blocked host (for example, download.blender.org), check network.hosts and ask the operator for approval.`,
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
        const { params, note } = cappedParams(method, isObject(args.params) ? args.params : undefined);
        const answer = await context.call(callOf(runId, { method, ...(params === undefined ? {} : { params }) }));
        if (answer.status >= 400 || answer.tooBig) return resultOf(answer);
        const body = json(answer);
        if (method === "screen.shot" && body.ok !== false && isObject(body.value) && body.value.eof === false) return wholeShot(context, runId, body);
        const said = note ?? (method === "exec.run" ? stoppedNote(body.value, Number(params?.timeoutMs)) : undefined);
        return callResult(method, said ? { ...body, note: said } : body, params);
      },
      late: (args) => `Its answer is not kept: read what it did on the computer (files.read, process.list) with computers_call ${JSON.stringify(String(args.id ?? ""))}. Run work that takes longer than a call waits with computers_exec, and wait for it with process.wait.`,
    },
    {
      name: "computers_exec", title: "Run a command in the background", annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      outputSchema: COMPUTER_OUTPUT.exec,
      description: "Starts a long command on a held computer in the background (a build, a training job, a server), with its size as env, and answers at once with its process; the computer stays held while it runs. A tasks client gets a task whose end says exitCode, signal, ended_by and encoding, ttlMs to when that end goes. Else follow it with computers_call process.wait and process.read.",
      docs: `Starts a command on the computer in the background (POST /v2/computers/held/{id}/exec: process.start) and answers at once, for work longer than a call should wait on (a build, a test run, a training job, a server). The computer stays held while it runs, with no call needed, and for its minutes after it ends (to read what it left), up to the computer's lifetime; it is billed meanwhile, so stop a server you no longer need. On a sized computer the command gets its size as env beside yours (AGENTRUN_CPUS, AGENTRUN_MEMORY_MB, AGENTRUN_DISK_GB, AGENTRUN_SIZE, OMP_NUM_THREADS, each where the size says it; a name your env sets is yours). A client that takes MCP tasks (io.modelcontextprotocol/tasks) gets it as a task: tasks/get says working with the ends of its output, then completed with its exitCode, signal, ended_by ("itself", or "release", "cap" or "idle" when its computer's let-go killed it; unread: true, with a note, when that let-go could not read its end, so its output is unknown), stdout and stderr (the last ${EXEC_TAIL >> 10} KiB of each at most, as text when UTF-8, else base64 of every byte, encoding saying which; less when the answer would pass ${MAX_TEXT >> 10} KiB, its note naming the first byte shown), its end kept from then for a day (ttlMs: from the task's createdAt to when that end goes); tasks/cancel kills it; once computers_release let the computer go, tasks/get answers the end the release kept (a command still running then killed by it) for a day. Any other client gets the process's id (process_id) and pid, and follows it with computers_call: process.wait {id, timeoutMs} (${WAIT_MS} or less: Claude Code cuts a tool call that answers nothing for 60 s, unless its MCP_TOOL_TIMEOUT raises that) and process.read {id, stream: "stdout", offset}. A command that ends in seconds is simpler as computers_call exec.run, which gets the same size env.`,
      inputSchema: {
        type: "object", required: ["id", "argv"],
        properties: {
          id: { type: "string", description: "The computer's id, from computers_start." },
          argv: { type: "array", items: { type: "string" }, minItems: 1, description: "The program and its arguments, never a shell string: [\"sh\", \"-c\", \"...\"] for a shell." },
          cwd: { type: "string", description: "Optional: where it runs, absolute or from the user's home." },
          env: { type: "object", additionalProperties: { type: "string" }, description: "Optional: variables added to its environment." },
        },
      },
      run: async (args, context) => {
        const computerId = text(args, "id");
        const answer = await context.call({ method: "POST", path: `/computers/held/${id(computerId)}/exec`, body: pick(args, ["argv", "cwd", "env"]) });
        if (answer.status >= 400 || answer.tooBig) return resultOf(answer);
        const body = json(answer);
        const processId = body.process_id;
        if (typeof processId !== "string") return resultOf(answer);
        if (!declaresTasks(context.client)) return ownResult({ ...body, poll: execPoll(computerId, processId) });
        const taskId = `exec:${computerId}:${processId}`;
        const info = await asTask(taskId, () => processOf(processCall(context, computerId), processId));
        const createdAt = new Date(Number(info.startedAt)).toISOString();
        return { resultType: "task", taskId, status: "working", createdAt, lastUpdatedAt: createdAt, ttlMs: null, pollIntervalMs: TASK_POLL_MS };
      },
      late: (args) => `The command may have started: read the computer's processes with computers_call {id: ${JSON.stringify(String(args.id ?? ""))}, method: "process.list"} before you start it again.`,
    },
    {
      name: "computers_push", title: "Push files onto a computer", annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      outputSchema: COMPUTER_OUTPUT.push,
      description: `Unpacks a tar archive (gzip or not) into the folder \`to\` on the computer, made where missing (POST /v2/computers/held/{id}/push, through the computer's tar.push), and answers {id, to, files_hash, files, bytes, unchanged, entries}. This server runs the tool, not your machine, so the archive comes as its bytes or from where this server can fetch it: tar_base64, a small archive's bytes in base64 (an MCP request is 1 MiB at most: about 700 KiB of archive); or url, an https address on a public host this server downloads it from (a presigned object-store link: up to ${MAX_PUSH_BYTES >> 20} MiB). A folder of yours bigger than you'd put in a tool call: archive it and send it to the route yourself (curl --data-binary @code.tar.gz '<server>/v2/computers/held/{id}/push?to=/home/user/app'). ignore leaves names out (node_modules, *.pyc, docs/**; a folder matched leaves out all in it). files_hash is a sha256 over the paths, permission bits and bytes pushed: a push whose hash is the last one's into the same \`to\` answers unchanged: true and sends nothing, unless force. A push adds and replaces files; it deletes none.`,
      inputSchema: {
        type: "object", required: ["id", "to"],
        properties: {
          id: { type: "string", description: "The computer's id, from computers_start." },
          to: { type: "string", description: "The folder on the computer it unpacks into: an absolute path, made where missing." },
          tar_base64: { type: "string", description: "The archive's bytes in base64 (a tar, or a tar.gz). Not with url." },
          url: { type: "string", description: "An https address on a public host this server downloads the archive from. Not with tar_base64." },
          ignore: { type: "array", items: { type: "string", minLength: 1 }, maxItems: MAX_IGNORE, description: "Optional: name patterns left out (* within one part, ** across parts, ? one character)." },
          force: { type: "boolean", description: "Optional: push even when files_hash is the last push's." },
        },
      },
      run: async (args, context) => {
        const computerId = text(args, "id");
        const to = text(args, "to");
        const bytes = await archiveOf(args, download, context.signal, context.requestId);
        if (!Buffer.isBuffer(bytes)) return bytes.again;
        if (args.ignore !== undefined && (!Array.isArray(args.ignore) || !args.ignore.every((one) => typeof one === "string" && one !== "" && !one.includes(",")))) throw new ArgumentError("ignore", "wrong_type", "ignore is a list of name patterns, none with a comma");
        if (args.force !== undefined && typeof args.force !== "boolean") throw new ArgumentError("force", "wrong_type", "force is true or false");
        const query = { to, ...(args.ignore === undefined || args.ignore.length === 0 ? {} : { ignore: args.ignore.join(",") }),...(args.force === true ? { force: "true" } : {}) };
        return resultOf(await context.call({ method: "POST", path: `/computers/held/${id(computerId)}/push`, query, raw: bytes, headers: { "content-type": "application/octet-stream" } }));
      },
      late: (args) => `The push may still land: read what is in ${JSON.stringify(String(args.to ?? ""))} with computers_call {id: ${JSON.stringify(String(args.id ?? ""))}, method: "files.list"}; a push of the same files again answers unchanged once one landed whole.`,
    },
    {
      name: "computers_volumes", title: "List named volumes", annotations: READ,
      outputSchema: COMPUTER_OUTPUT.volumes,
      description: "The named volumes computers_start's volumes made or mounted here (GET /v2/computers/volumes): each one's name, provider, size_bytes (null where the provider reads none back), created_at, and mounted_by, the computers not ended that mount it. A volume outlives its computers: delete it with computers_volume_delete once its files are no longer needed.",
      inputSchema: { type: "object", properties: {} },
      run: async (_args, context) => resultOf(await context.call({ method: "GET", path: "/computers/volumes" })),
    },
    {
      name: "computers_volume_delete", title: "Delete a named volume", annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      outputSchema: COMPUTER_OUTPUT.volume_delete,
      description: "Deletes a named volume and every file in it on its provider (DELETE /v2/computers/volumes/{name}); it can't be undone. Refused (409 volume_in_use, details.ids) while a computer not ended mounts it: release that computer first.",
      inputSchema: { type: "object", required: ["name"], properties: { name: { type: "string", maxLength: MAX_ASKED_NAME, description: "The volume's name, as computers_volumes lists it." } } },
      run: async (args, context) => resultOf(await context.call({ method: "DELETE", path: `/computers/volumes/${id(text(args, "name"))}` })),
      late: () => "Its delete may have landed: read computers_volumes, which no longer lists it once it is deleted.",
    },
    {
      name: "computers_port", title: "Open a port of a computer", annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      outputSchema: COMPUTER_OUTPUT.port,
      description: "Start the server first. Opens a listening TCP port on the held computer to the internet through the provider's tunnel. Returns {url, auth}. Send auth.header with auth.value on each request (401 without it). Keep the value secret. The tunnel closes on release.",
      inputSchema: {
        type: "object", required: ["id", "port"],
        properties: {
          id: { type: "string", description: "The computer's id, from computers_start." },
          port: { type: "integer", minimum: 1, maximum: 65535, description: "The port the program listens on, on the computer." },
        },
      },
      run: async (args, context) => resultOf(await context.call({ method: "POST", path: `/computers/held/${id(text(args, "id"))}/ports`, body: pick(args, ["port"]) })),
      late: (args) => `The port may be open: read computers_list to see ${JSON.stringify(String(args.id ?? ""))} is still held; a port opened twice answers its URL again.`,
    },
    {
      name: "computers_list", title: "List held computers", annotations: READ,
      outputSchema: COMPUTER_OUTPUT.list,
      description: "The computers computers_start started that are still held, and those let go in the last day (GET /v2/computers/held): each one's id, provider, kind, state (waiting while it is up for your calls; ended once let go, with ended_by: release, cancel, expired, idle, lost, start_failed or start_timeout), expires_at (the fixed deadline), until, when it is let go if no call comes before (or at its max_seconds, if sooner), image, the image it started from as computers_start answered it (a provider default or a size's snapshot included, null if unknown), gpu (type and count), size_text (including the GPU), size, the CPUs and memory it got where known ({via, name?, cpus?, memory_gb?, disk_gb?}, else null), name, limits, age_s and gpu_seconds (seconds alive times its GPUs, final once ended). name: only the computers of that name. A start still on its way is listed too, under the id computers_start answered, state \"starting\" with the provider it is on, its name, limits, expires_at, age_s from the start and gpu_seconds 0, as it is stored, until the start's deadline or its max_seconds; one past it with no computer up is over. It only reads, and moves no start on: call computers_start again with the start's idempotency_key for that, and for its computer once it is up.",
      inputSchema: { type: "object", properties: { name: { type: "string", minLength: 1, maxLength: MAX_NAME, description: "Optional: list only the computers computers_start gave this name." } } },
      run: (args, context) => listRun(args, context),
    },
    {
      name: "computers_release", title: "Release a computer", annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      outputSchema: COMPUTER_OUTPUT.release,
      description: `Lets a held computer go and waits until it is (DELETE /v2/computers/held/{id}): answers {id, released: true, run_status, processes}, processes saying how each computers_exec command, and each computers_call process.start, on it ended (ended_by "itself", or "release" when the release killed it). It is billed until released.`,
      docs: `Lets the computer go (DELETE /v2/computers/held/{id}) and waits until its hold reads released and the run that held it has ended (up to ${RELEASE_MS / 1000} s); the computer is deleted with the run's end. Before it is let go, each command computers_exec started on it, and each process computers_call process.start started, is read and its end kept (one still running is killed first): processes gives each command, when it started in milliseconds since the epoch and how it ended ({task_id, process_id, argv, started_at, exit_code, signal, ended_by: "itself" or "release"}), and its task's tasks/get answers that end for a day after. Answers {id, released: true, run_status, processes}: the run's status then, "cancelled" for a computer computers_start held (its agent never started), still "queued" only when its end did not land in time. One already let go answers released too. A release that outlives ${MCP_TIMING.startMs / 1000} s answers {id, released: "requested"}: it goes on, and computers_list shows the computer gone once it is let go.`,
      inputSchema: { type: "object", required: ["id"], properties: { id: { ...RUN_ID, description: "The computer's id, from computers_start." } } },
      run: async (args, context) => {
        const computerId = text(args, "id");
        const timing = context.timing ?? MCP_TIMING;
        const released = await within(context.call({ method: "DELETE", path: `/computers/held/${id(computerId)}` }).then((answer) => ({ answer })), timing.startMs, () => undefined);
        if (!released) return ownResult({ id: computerId, released: "requested", next: "Its release goes on: computers_list shows the computer gone once it is let go. Call computers_release again to wait for it once more." });
        const body = released.answer.status === 200 && !released.answer.tooBig ? json(released.answer) : undefined;
        // Each command computers_exec (or a computers_call process.start) started on it: its task's id beside what became of it.
        if (body && Array.isArray(body.processes)) return ownResult({ ...body, processes: body.processes.map((one) => (isObject(one) ? { task_id: `exec:${String(body.id)}:${String(one.process_id)}`, ...one } : one)) });
        return resultOf(released.answer);
      },
      late: () => "Its release may still be going: read computers_list, which shows the computer gone once it is let go.",
    },
  ];
}
