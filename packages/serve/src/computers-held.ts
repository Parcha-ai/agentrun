// The held computers' routes, under /v2/computers (openapi.ts, tag computers): a sandbox, desktop or phone from the best
// provider here, held for its caller, who calls it and lets it go. The MCP endpoint's computer tools (mcp-computers.ts),
// the CLI's `agentrun computers` and the clients all call these routes, so they rank, start, fall back and let go alike.
//
//   GET    /computers/providers        the router's picks for a kind, and why each other provider is skipped
//   POST   /computers/held             a computer started: the walk over the picks (below), 201 once one is up, or 202
//                                      at once with `wait: false`, the walk then advanced by GET
//   GET    /computers/held             the ones still held, and those let go in the last day (`name`: by its name)
//   GET    /computers/held/{id}        one; a walk's first run advances its walk one step
//   POST   /computers/held/{id}/call   a protocol call (server.ts: the handler POST /runs/{id}/computer/call has)
//   POST   /computers/held/{id}/exec   a command in the background, through that handler (computer-exec.ts execRoute)
//   POST   /computers/held/{id}/push   a tar unpacked by its tar.push, through that handler (computers-push.ts)
//   DELETE /computers/held/{id}        let go, and read until its run ended
//   GET    /computers/volumes          the named volumes a start's needs.volumes kept here, and who mounts each
//   DELETE /computers/volumes/{name}   one deleted on its provider, refused while a computer not ended mounts it
//
// Named volumes (needs.volumes, a sandbox's): a start that names them takes the router's first pick alone (a volume made
// on one provider is not on the next), and a name a start here kept before pins it to that provider (volumesHome).
//
// Each is routes this server has, called in process with the caller's token (in-process.ts), as the MCP tools' calls
// are. A held computer is an inline run (POST /runs) of a one-line agent whose definition names the computer, started
// with hold: true and with no agent (its in-process call's AGENTLESS, run-launch.ts hold.agent false), so its computer
// comes up and waits for its owner, its agent never started and refused every start (computer-held.ts NO_AGENT). It
// holds no run's folder, in either mode, on any provider: nothing of this machine or the run's disk is in it, so a
// vendor's sandbox serves one on a server whose run folders are on its own disk (Mode 1) and on one with Archil (Mode 2)
// alike. Its id is that run's. The provider is the router's choice (the computer package's routeComputer): the
// providers that can serve such a computer here (deps.ready), ranked by the measured table (ROUTE_TABLE). A
// caller says what it needs, never a vendor: an image, GPUs, an isolation at least; the router picks only among
// providers whose declared configurations give them (their descriptors', read with no vendor call). Providers are as
// this server has them (the deps' providers: serve's registryHere, the view a run's start reads), so an image the
// operator names here (E2B's AGENTRUN_E2B_TEMPLATE, Daytona's AGENTRUN_DAYTONA_SNAPSHOT) is one a caller may ask for.
//
// The walk: a start tries the picks in order, up to MAX_TRIES per choice, each one a run of its own (an attempt). An attempt whose
// computer is not up within its provider's start window, or whose run failed, is let go (letGo) and the next is made; when its end is not
// seen, the walk stops there (computer_cleanup_unconfirmed), since it may still bring a computer up. The walk is its
// runs and one record: its first attempt's run id is the walk's (minted here), each next attempt's run id is made from
// it (attemptId), and every attempt carries the walk in its labels (WALK: the first's id, the providers in turn, how they
// were ranked); its record (a setting, walkKey) says which attempt is on once it moved past its first, and that it was
// let go (DELETE) once it was, so a read on any server, or after a restart, finds where a walk is from the store alone.
// The record moves on before the attempt it leaves is let go: a cancelled attempt the record has left is no end of the
// walk, and a reader that comes after a step stopped part way makes the next attempt that step would have.
// The record goes once the start settles up or over; a stop, or a walk left starting, goes once the start is past
// its deadline (WALK_MS) twice over, swept by a later start: past the deadline no attempt is made, so the runs and the
// clock say it is over without the record.
// One step (stepOf) reads the attempts made so far and moves the last one on; POST /computers/held with `wait` steps
// until the walk ends, and a GET of the walk's first run steps once. DELETE of a walk still starting stops it (its
// record) and lets go each attempt not ended: nothing more is made, by it or by a reader in the middle of a step.
//
// An Idempotency-Key makes a retry answer the computer the first call got: the first attempt is a create under the key
// (POST /runs with AgentRun-Replay-Only reads it back), every next one has its own run id, so a retry reads the walk the
// first call made and never makes another. Two starts under one key at once each mint a walk, and one create wins; the
// other's is refused (idempotency_mismatch, or idempotency_in_progress), and it answers the winner's walk as a retry
// does. The keys are in a space of their own (KEY_SPACE), which no client's Idempotency-Key can name, and a run found
// under one is answered only when it is a computer these routes hold (heldStart): any other is refused, never released
// or cancelled.
//
// What bounds a computer: the token on every call, the hold's idle minutes (computer-held.ts), its lifetime cap
// (the server's or a shorter `limits.max_seconds`: its runner lets it go that long after the start, whatever runs on it, and a call
// or exec past it is refused here first; runner/held-run.ts), its release, and the janitor, which ends any computer
// past its deadline or whose run is over. No money cap does (HELD_CAP_WORDS): a start that asks one is refused.
//
// Every answer of a computer says its `name` (the caller's, a label: GET /computers/held?name= finds it), its `limits`,
// `expires_at`, `age_s` and `gpu_seconds` (its provider's create to its delete, times its GPUs: jobOf). A computer let go reads and
// lists as `state: "ended"` with `ended_by` for a day after (ENDED_LISTED_MS), so a client that lost its ids finds what
// ran, how it ended, and its GPU-seconds.
import { createHash } from "node:crypto";
import { hostScopeOf } from "./host-scope.js";
import { canonical } from "./store/agent-body.js";
import { setTimeout as sleep } from "node:timers/promises";
import { asksSize, builtImageName, type CallerImage, callerImageKey, checkVolumes, type ComputerSettingKind, configurationOf, connectOf, type GpuSpec, type ImageSpec, imageChoice, imageChoicesOf, imageSpecDigest, imageSpecIssues, isImageSpec, ISOLATION_NEEDS, keptImageSpec, offerOf, type ProviderEntry, providerSizes, type RoutePick, type RouteRequest, type RouteRow, type RouteSetting, routeComputer, selectingImage, servingRefusals, SIZED_KINDS, type SizeFit, WORK } from "@parcha/agentrun-computer";
import { PHONE_IN_USE } from "./computer-capacity.js";
import { BODY_FIELDS } from "./body-fields.js";
import { endOf, endsBefore, ExecError, type ExecRead, killExec, type ProcessCall, readExec, WAIT_MS } from "./computer-exec.js";
import { PUSH_PREFIX } from "./computers-push.js";
import { type Agentless, HELD_KINDS, HOLD_MAX_MINUTES } from "./computer-held.js";
import { ApiError, type InputIssue, invalid } from "./errors.js";
import { LONE_SURROGATE, MAX_LABEL_VALUE } from "./run-labels.js";
import { isTerminalStatus } from "./run-status.js";
import { STARTED_IMAGE_PREFIX, startedImage } from "./image-builds.js";
import { uuidv7, uuidv7Ms } from "./ids.js";
import { type Dispatch, HELD_SOURCE } from "./in-process.js";
import type { Answered } from "./mcp-tool.js";
import { registerNotSecretWrite } from "./secret-writes.js";
import { FINAL_STATES, type Runs, type Settings } from "./store/index.js";
import { type Availability, type CapacityProvider, capacityFit, capacityResolver, saveChoice, sweepChoices } from "./computer-availability.js";
import { isObject, type Json } from "./validate.js";
import { MAX_ASKED_NAME, ownerTag, providerVolumeName, type VolumeOwner } from "./volume-owner.js";
import { type NetworkPolicy, networkPolicy } from "./computer-network.js";
import { unavailableHere } from "./workspace-held-providers.js";
import { workspaceNow } from "./workspace-scope.js";
import { COMPUTER_LABEL, heldKeyUsed, RUN_DELETED } from "./held-key-used.js";
import { runOriginOf } from "./idempotency.js";
import { sizeForCreate } from "./workspace/resolve-computer.js";

// Under /computers, beside the provider keys' secret writes: none of these takes or drops a key.
registerNotSecretWrite("startHeldComputer", "A held computer's start makes a run on the provider keys saved here and writes none.");
registerNotSecretWrite("callHeldComputer", "A protocol call goes to the held computer and writes no key.");
registerNotSecretWrite("execHeldComputer", "A command started on the held computer writes no key.");
registerNotSecretWrite("openHeldComputerPort", "A port opened through the held computer's provider writes no key: the provider's token is answered, never kept.");
registerNotSecretWrite("releaseHeldComputer", "Letting a held computer go ends its run and writes no key.");
registerNotSecretWrite("deleteComputerVolume", "A volume's delete goes to its provider and writes no key.");
registerNotSecretWrite("pushHeldComputer", "A push writes files on the held computer and no key.");

/** What the held computers' routes read beyond the routes: the server's providers (its kind registry's, --faux's under
 *  --faux), each as this server has it now (registryHere: the image its operator names here, namedImage, as a run's
 *  start reads it), the measured table they are ranked by, and the clock each pick's age_days is read on (shown only:
 *  the rank and the skips are the table's own, judged against its newest measurement). `ready`: whether a computer of
 *  `kind` on `provider` can be had here now as one held with no agent, which holds no run's folder (server.ts
 *  computerReady with noFolder: its keys, its daemon, its program on this machine, the network), or why not. */
export interface ComputersDeps {
  readonly boxAllow?: "none" | readonly string[];
  readonly explicitNetwork?: boolean;
  readonly heldUsageFor?: (runId: string) => Promise<Agentless["heldUsage"]>;
  /** The network rule run `runId`'s launch was made with (Agentless.startedWith); undefined where it names none. */
  readonly startedWith?: (runId: string) => Promise<Agentless["startedWith"]>;
  readonly launchNetwork?: (runId: string) => Promise<NetworkPolicy | undefined>;
  readonly capacityProvider?: CapacityProvider;
  readonly capacityDeadline?: number;
  readonly providers: () => Promise<readonly ProviderEntry[]>;
  readonly ready: (setting: { readonly kind: string; readonly provider: string }) => Promise<{ readonly ok: true } | { readonly refused: string }>;
  readonly table: readonly RouteRow[];
  /** The maximum lifetime of a new held computer, in seconds, from the first attempt. */
  readonly maxSeconds?: number;
  readonly now: () => Date;
  /** The store's settings, where a walk's record is (walkKey): read, set and removed by compare-and-set alone, and swept
   *  by age (sweepWalks). */
  readonly walks: Pick<Settings, "get" | "putIfAbsent" | "replaceIf" | "removeIf" | "all">;
  /** Deletes `provider`'s volume `name` with this server's keys for it (its provider's deleteVolume): whether it had one.
   *  A refusal is thrown in words (ApiError). */
  readonly deleteVolume: (provider: string, name: string) => Promise<{ readonly deleted: boolean }>;
  /** The owner of run `runId`'s named volumes (volume-owner.ts): its workspace, null for none (the store's runs.workspace),
   *  undefined for no such run. */
  readonly runOwner: (runId: string) => Promise<VolumeOwner | undefined>;
  /** Last public runner phase, read only if a claimed attempt times out. */
  readonly startPhase?: (runId: string) => Promise<string | undefined>;
  /** Whether run `runId` is over, read from the store with no caller's scope (sweepWalks): undefined for no such run. A
   *  caller's own read answers another workspace's run 404, which is not a run gone. */
  readonly runOver: (runId: string) => Promise<boolean | undefined>;
  /** The ends of the processes its owner started on computer `runId` that its runner kept as it let it go (at its cap or
   *  its hold's idle minutes: the hold's released entry, computer-held.ts heldIn), by process id; none for any other. */
  readonly runnerEnds: (runId: string) => Promise<Readonly<Record<string, Json>>>;
  /** The computers run `runId` made, each from its provider's create (`startedAt`, ms) to its proven delete (`endedAt`,
   *  null while none is) with its GPUs (the store's computer intervals): what gpu_seconds is read from. */
  readonly intervals: (runId: string) => Promise<readonly { readonly startedAt: number; readonly endedAt: number | null; readonly gpuCount: number | null }[]>;
  /** How often a start and a release read the run while they wait, how long an attempt has to come up, a release to
   *  land and a whole start to end (defaults POLL_MS, START_MS, RELEASE_MS, windowsOf): a test's. */
  readonly timing?: { readonly pollMs?: number; readonly startMs?: number; readonly releaseMs?: number; readonly walkMs?: number; readonly execKeepMs?: number };
}

/** A route's answer: its status and JSON body, and any headers of its own. */
export type HeldAnswer = { status: number; body: Json; headers?: Record<string, string> };

/** A conformance pass more than this many days before the table's newest measurement does not count: its provider is
 *  not offered. The clock never enters it. */
export const MAX_AGE_DAYS = 14;
const DAY_MS = 86_400_000;
/** How long a provider without a start window has to bring its computer up, and how many providers a start tries. */
export const START_MS = 90_000;
export const MAX_TRIES = 3;
/** How long a release waits for the hold to read released and its run to end. */
export const RELEASE_MS = 30_000;
/** How long a let-go attempt's run is read for its end. */
const END_MS = 15_000;
const POLL_MS = 1_000;
/** How long one attempt has whose computer starts from an image the caller asked: a spec's build, or the vendor's first
 *  pull of a registry image, takes minutes (the computer package's builds wait 20 at most), so 20 more than START_MS. */
export const IMAGE_START_MS = START_MS + 1_200_000;
/** How long a whole start has from its first attempt's create: each try's START_MS and the END_MS its let-go is read
 *  for, and a minute more. Past it no attempt is made, and a start whose computer is not up is over. */
export const WALK_MS = MAX_TRIES * (START_MS + END_MS) + 60_000;
/** A whole start's deadline where it asked an image (its first run's WALK.image label): IMAGE_START_MS each try. */
export const IMAGE_WALK_MS = MAX_TRIES * (IMAGE_START_MS + END_MS) + 60_000;
/** A start keeps the windows it was offered. A fallback can skip a pick, so look up each window
 *  by provider in the original plan. Asking for an image still allows at least the image window. */
export function windowsOf(labels: Record<string, unknown> | undefined, timing?: ComputersDeps["timing"]) {
  const plan = String(labels?.[WALK.plan] ?? "").split(" ");
  const saved = String(labels?.[WALK.windows] ?? "").split(" ").map(Number);
  const image = labels?.[WALK.image] !== undefined;
  const window = (provider: string): number => {
    const ms = saved[plan.indexOf(provider)] || START_MS;
    return timing?.startMs ?? (image ? Math.max(ms, IMAGE_START_MS) : ms);
  };
  // Keep the ordinary walk budget, adding only a slower pick's extra time.
  const base = timing?.startMs ?? (image ? IMAGE_START_MS : START_MS);
  const extra = plan.reduce((sum, id) => sum + Math.max(0, window(id) - base), 0);
  return { window, walkMs: timing?.walkMs ?? MAX_TRIES * (base + END_MS) + 60_000 + extra };
}

/** The label every held computer's run carries, which the list finds them by. */
export { COMPUTER_LABEL };
/** The labels every attempt of a walk carries: the walk's first run, its providers in turn, how they were ranked (fast,
 *  cheap, or named), and the needs a run's own read does not say (the region asked, the least isolation, the image asked,
 *  which an exact type's pinned image takes the place of on its run, and the size asked, as sizeAskOf writes it). Each
 *  attempt carries one more of its own, `sized`: the size its provider gives it (sizeJson), where one is known. */
export const WALK = { first: "agentrun.computer.walk", plan: "agentrun.computer.plan", windows: "agentrun.computer.windows", route: "agentrun.computer.route", region: "agentrun.computer.region", isolation: "agentrun.computer.isolation", image: "agentrun.computer.image", size: "agentrun.computer.size", sized: "agentrun.computer.sized" } as const;
/** The labels a start's own words put on every attempt of its walk: the caller's name for the computer (GET
 *  /computers/held?name= finds it by it), and its lifetime cap in seconds. */
export const JOB = { name: "agentrun.computer.name", maxSeconds: "agentrun.computer.max_seconds", defaultSeconds: "agentrun.computer.default_seconds" } as const;
/** The most characters of a computer's name, and the most seconds its `limits.max_seconds` may be (a week). */
export const MAX_NAME = 64;
export const MAX_SECONDS = 7 * 24 * 60 * 60;
const DEFAULT_SECONDS = DAY_MS / 1000;

/** Read once at server startup. Every attempt carries the same limit to its runner. */
export function heldMaxSeconds(value: string | undefined): number {
  if (value === undefined) return DEFAULT_SECONDS;
  const seconds = Number(value);
  if (!/^\d+$/.test(value.trim()) || !Number.isSafeInteger(seconds) || seconds < 1 || seconds > MAX_SECONDS) {
    throw new Error(`AGENTRUN_HELD_MAX_SECONDS must be a whole number from 1 to ${MAX_SECONDS}`);
  }
  return seconds;
}

/** How long an ended computer is listed (GET /computers/held) and read after it ended: a day, as its commands' ends are
 *  kept (EXEC_KEEP_MS). */
const ENDED_LISTED_MS = 24 * 60 * 60_000;
/** The held agent's instructions, and its run's input: no model reads them, since its agent is never started. */
export const HELD_INSTRUCTIONS = "A computer held for its caller, who calls it through the held computers' routes; no agent runs on it.";
/** The inline agent's version in its source: one more when its definition (below) changes, so a new revision is made. */
const DEFINITION_VERSION = "1";
export const PREFERS = ["fast", "cheap"] as const;
type Prefer = (typeof PREFERS)[number];
/** A hold's states while its computer is up for its owner. */
const UP = new Set(["waiting", "started", "ended"]);

/** What a caller needs of a computer (gpu, image, isolation, and a sandbox's or a desktop's size: one of its provider's sizes by name,
 *  or CPUs and memory at least), as the router reads it; and a sandbox's named volumes by mount path, which the router
 *  reads as asked or not (routeAsk; GET /computers/providers?volumes=true asks with none named, `{}`). */
export type Needs = Pick<RouteRequest, "gpu" | "image" | "isolation" | "size" | "cpus" | "memoryGb"> & { readonly volumes?: Readonly<Record<string, string>> };
/** Needs as the router takes them: volumes asked or not. */
const routeAsk = ({ volumes, ...rest }: Needs): Omit<RouteRequest, "kind" | "prefer"> => ({ ...rest, ...(volumes === undefined ? {} : { volumes: true }) });
/** The most characters of a size's name a caller may ask for: a provider's names are short (`cpu-4x8`, `standard-2`). */
const MAX_SIZE_NAME = 64;
/** The most CPUs and GB of memory a caller may ask for: past every provider's catalog, so the router's words say why. */
const MAX_CPUS = 1024;
const MAX_MEMORY_GB = 8192;

/** A run's read as these routes use it (GET /runs/{id}). */
export type RunRead = {
  run_id: string;
  status: string;
  claim?: object | null;
  created_at?: string;
  ended_at?: string | null;
  error?: { code?: string; message?: string; details?: { reason?: string } } | null;
  labels?: Record<string, string>;
  computer?: { kind?: string; provider?: string; image?: CallerImage; gpu?: GpuSpec; cpus?: number; memory_mb?: number; volumes?: Record<string, string>; held?: { state?: string; until?: string; minutes?: number; agent?: boolean; why?: string } };
};

/** A route's answer passed on as these routes' own (its refusal's envelope as it is), thrown out of the steps below and
 *  answered by heldComputersRoute. */
class Passed extends Error {
  constructor(readonly answer: HeldAnswer) {
    super(`passed on: ${answer.status}`);
  }
}
const bodyOf = (answer: Answered): Json => {
  const parsed = answer.bytes.length ? (JSON.parse(answer.bytes.toString("utf8")) as unknown) : {};
  return isObject(parsed) ? parsed : { value: parsed };
};
const passed = (answer: Answered): Passed => new Passed({ status: answer.status, body: bodyOf(answer) });
const id = encodeURIComponent;

// ---- What a caller asks ----

const issue = (field: string, reason: string, message: string): InputIssue => ({ field, reason, message });
const kindIssue = (field: string, value: unknown): InputIssue | undefined =>
  typeof value === "string" && (HELD_KINDS as readonly string[]).includes(value) ? undefined : issue(field, value === undefined ? "missing" : "not_an_option", `${field} is one of ${HELD_KINDS.join(", ")}`);
const textIssue = (field: string, value: unknown): InputIssue | undefined => (value === undefined || (typeof value === "string" && value !== "") ? undefined : issue(field, "wrong_type", `${field} is a non-empty string`));
const choiceIssue = (field: string, value: unknown, options: readonly string[]): InputIssue | undefined =>
  value === undefined || (typeof value === "string" && options.includes(value)) ? undefined : issue(field, "not_an_option", `${field} is one of ${options.join(", ")}`);
const gpuIssue = (field: string, gpu: unknown): InputIssue | undefined =>
  gpu === undefined || (isObject(gpu) && Object.keys(gpu).every((key) => key === "type" || key === "count") && typeof gpu.type === "string" && gpu.type !== "" && Number.isSafeInteger(gpu.count) && (gpu.count as number) >= 1)
    ? undefined
    : issue(field, "wrong_type", `${field} is {type, count}: a GPU type a provider declares (GET /v2/computers/providers lists them) and how many, 1 or more`);
/** A sandbox's or a desktop's size asked: `size`, a name one of its provider's sizes has, or `cpus` and `memory_gb`
 *  (either or both), at least that many; never both ways. `at` is where they are (`needs.` in a body, none in a query);
 *  `kind`, where known, is one that takes a size (SIZED_KINDS). */
function sizeIssues(at: string, size: unknown, cpus: unknown, memoryGb: unknown, kind: unknown): InputIssue[] {
  const amount = (field: string, value: unknown, most: number, unit: string): InputIssue | undefined =>
    value === undefined || (typeof value === "number" && Number.isFinite(value) && value > 0 && value <= most) ? undefined : issue(`${at}${field}`, "wrong_type", `${at}${field} is a number of ${unit} above 0, at most ${most}: the least the computer has`);
  const asked = [size, cpus, memoryGb].some((one) => one !== undefined);
  return [
    size === undefined || (typeof size === "string" && size !== "" && [...size].length <= MAX_SIZE_NAME) ? undefined : issue(`${at}size`, "wrong_type", `${at}size is the name of one of a provider's sizes (a pick's \`sizes\`), 1 to ${MAX_SIZE_NAME} characters`),
    amount("cpus", cpus, MAX_CPUS, "CPUs"),
    amount("memory_gb", memoryGb, MAX_MEMORY_GB, "GB"),
    size !== undefined && (cpus !== undefined || memoryGb !== undefined) ? issue(`${at}size`, "not_allowed", `${at}size names a size, so ${at}cpus and ${at}memory_gb go without it: ask by name or by CPUs and memory, not both`) : undefined,
    asked && kind !== undefined && !isSized(kind) ? issue(`${at}${size !== undefined ? "size" : cpus !== undefined ? "cpus" : "memory_gb"}`, "not_allowed", `only a ${SIZED_KINDS.join(" or a ")} takes a size, not a ${String(kind)}`) : undefined,
  ].filter((one): one is InputIssue => one !== undefined);
}
/** Whether a computer of `kind` takes a size. */
const isSized = (kind: unknown): boolean => (SIZED_KINDS as readonly unknown[]).includes(kind);
/** A query parameter's number: a decimal one, else NaN (which sizeIssues refuses). */
const numberParam = (value: string | undefined): number | undefined => (value === undefined ? undefined : /^[0-9]+(\.[0-9]+)?$/.test(value) ? Number(value) : Number.NaN);
/** A size asked, as needs keep it: the name, or the CPUs and memory. */
const sizeNeeds = (size: unknown, cpus: unknown, memoryGb: unknown): Pick<Needs, "size" | "cpus" | "memoryGb"> => ({
  ...(size === undefined ? {} : { size: size as string }), ...(cpus === undefined ? {} : { cpus: cpus as number }), ...(memoryGb === undefined ? {} : { memoryGb: memoryGb as number }),
});

/** Volumes by their paths in order, so one ask reads as one text however its keys came. */
const sortedVolumes = (volumes: Readonly<Record<string, string>>): Record<string, string> => Object.fromEntries(Object.entries(volumes).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

/** What GET /computers/providers asks: its query, checked (422 by parameter). No kind: each held kind. */
export function providersAsk(query: URLSearchParams): { live?: true; kinds: readonly string[]; single: boolean; prefer: Prefer; region?: string; needs: Needs } {
  const get = (name: string): string | undefined => query.get(name) ?? undefined;
  const live = get("live");
  const [kind, prefer, region, image, isolation, gpuType, gpuCount, size, cpusParam, memoryParam, volumes] = ["kind", "prefer", "region", "image", "isolation", "gpu_type", "gpu_count", "size", "cpus", "memory_gb", "volumes"].map(get);
  const count = gpuCount === undefined ? undefined : /^[1-9][0-9]{0,5}$/.test(gpuCount) ? Number(gpuCount) : Number.NaN;
  const [cpus, memoryGb] = [numberParam(cpusParam), numberParam(memoryParam)];
  const issues = [
    choiceIssue("live", live, ["true", "false"]),
    kind === undefined ? undefined : kindIssue("kind", kind),
    choiceIssue("prefer", prefer, PREFERS),
    textIssue("region", region),
    textIssue("image", image),
    choiceIssue("isolation", isolation, ISOLATION_NEEDS),
    (gpuType === undefined) !== (gpuCount === undefined) ? issue(gpuType === undefined ? "gpu_type" : "gpu_count", "missing", "gpu_type and gpu_count go together: a GPU type a provider declares and how many") : textIssue("gpu_type", gpuType),
    Number.isNaN(count) ? issue("gpu_count", "wrong_type", "gpu_count is a whole number, 1 or more") : undefined,
    ...sizeIssues("", size, cpus, memoryGb, kind),
    volumes === undefined || volumes === "true" ? undefined : issue("volumes", "not_an_option", "volumes is true: only providers that mount named volumes (a start's needs.volumes)"),
  ].filter((one): one is InputIssue => one !== undefined);
  if (issues.length) throw invalid(issues);
  const needs: Needs = { ...(gpuType !== undefined && count !== undefined ? { gpu: { type: gpuType, count } } : {}), ...(image === undefined ? {} : { image }), ...(isolation === undefined ? {} : { isolation: isolation as Needs["isolation"] }), ...sizeNeeds(size, cpus, memoryGb), ...(volumes === undefined ? {} : { volumes: {} }) };
  return { ...(live === "true" ? { live: true as const } : {}), kinds: kind ? [kind] : HELD_KINDS, single: kind !== undefined, prefer: (prefer ?? "fast") as Prefer, ...(region === undefined ? {} : { region }), needs };
}

/** The fields POST /computers/held takes, and its `needs` takes. */
const START_FIELDS: readonly string[] = BODY_FIELDS.startHeldComputer;
const NEEDS_FIELDS: readonly string[] = ["gpu", "image", "isolation", "size", "cpus", "memory_gb", "volumes"];
/** needs.volumes' issue, in the words the computer package's checkVolumes gives (the paths and names a provider takes,
 *  each name MAX_ASKED_NAME characters at most: volume-owner.ts); a sandbox's alone. */
const volumesIssue = (volumes: unknown, kind: unknown): InputIssue | undefined => {
  if (volumes === undefined) return undefined;
  if (kind !== undefined && kind !== "sandbox") return issue("needs.volumes", "not_allowed", `only a sandbox mounts named volumes, not a ${String(kind)}`);
  const [refused] = checkVolumes(volumes, { volumes: { via: "" } }, WORK, MAX_ASKED_NAME);
  return refused === undefined ? undefined : issue("needs.volumes", "invalid", `needs.volumes maps each absolute path to a volume's name: ${refused.message}`);
};

/** Why a held computer takes no `max_cost_usd`: a run's cap stops it at its next model request, and a held computer's
 *  run has no agent, so none ever comes, and its time goes on past any cap. Refused, never taken and left not to bite. */
export const HELD_CAP_WORDS = `A held computer takes no max_cost_usd: a cap stops a run at its next model request, and a held computer's run has no agent, so its time would go on past the cap. Use limits.max_seconds to shorten the server lifetime limit (default ${DEFAULT_SECONDS} seconds). The computer expires even with active work. It is also let go once no call comes for hold_minutes, and by DELETE /v2/computers/held/{id} when you are done.`;

/** A computer's name as a start gives it and a list filters by it: text of 1 to MAX_NAME characters (code points), no
 *  control character, whole characters (a label's value: run-labels.ts). */
const nameIssue = (field: string, value: unknown): InputIssue | undefined =>
  value === undefined || (typeof value === "string" && [...value].length >= 1 && [...value].length <= MAX_NAME && !/[\u0000-\u001f\u007f]/.test(value) && !LONE_SURROGATE.test(value))
    ? undefined
    : issue(field, "wrong_type", `${field} is text of 1 to ${MAX_NAME} characters with no control character: a name of your own for the computer`);

/** needs.image's issues: a name (textIssue's), or for a sandbox a spec to build (image-spec.ts), each at its field. */
function imageIssues(image: unknown, kind: unknown): InputIssue[] {
  if (!isImageSpec(image)) return [textIssue("needs.image", image)].filter((one): one is InputIssue => one !== undefined);
  if (kind !== "sandbox") return [issue("needs.image", "not_allowed", `only a sandbox starts from an image built from a spec, not a ${String(kind)}: give an image's name`)];
  return imageSpecIssues(image, "needs.image").map(({ field, message }) => issue(field, "invalid", message));
}

/** What POST /computers/held asks: its body, checked (422 by field). */
type StartAsk = { order?: GpuSpec[]; kind: string; named: string; needs: Needs; prefer: Prefer; region?: string; minutes?: number; wait: boolean; name?: string; maxSeconds?: number };
/** limits.max_seconds above `ceiling`, in words: the server's limit for a new start, or MAX_SECONDS for any body. */
const secondsIssue = (ceiling: number) => issue("limits.max_seconds", "not_an_option", `limits.max_seconds is a whole number of seconds from 1 to ${ceiling} on this server: the computer is let go that long after its start, whatever runs on it`);
/** The body checked against MAX_SECONDS alone: the server's limit applies to a new start only (startAnswer), so a keyed
 *  retry of a start made under a higher limit still finds it. */
function startAsk(body: Json, ceiling: number = MAX_SECONDS): StartAsk {
  const needs = body.needs === undefined ? {} : body.needs;
  const limits = body.limits === undefined ? {} : body.limits;
  const issues = [
    ...Object.keys(body).filter((key) => !START_FIELDS.includes(key)).map((key) => issue(key, "not_allowed", key === "max_cost_usd" ? HELD_CAP_WORDS : `The body keeps no field ${key}.`)),
    nameIssue("name", body.name),
    ...(isObject(limits)
      ? [
          ...Object.keys(limits).filter((key) => key !== "max_seconds").map((key) => issue(`limits.${key}`, "not_allowed", key === "max_cost_usd" ? HELD_CAP_WORDS : `limits keeps no field ${key}: max_seconds`)),
          limits.max_seconds === undefined || (Number.isSafeInteger(limits.max_seconds) && (limits.max_seconds as number) >= 1 && (limits.max_seconds as number) <= ceiling) ? undefined : secondsIssue(ceiling),
        ]
      : [issue("limits", "wrong_type", "limits is an object: {max_seconds?}")]),
    kindIssue("kind", body.kind),
    textIssue("provider", body.provider),
    choiceIssue("prefer", body.prefer, PREFERS),
    textIssue("region", body.region),
    body.wait === undefined || typeof body.wait === "boolean" ? undefined : issue("wait", "wrong_type", "wait is true (answer once the computer is up) or false (answer at once, 202)"),
    body.hold_minutes === undefined || (Number.isSafeInteger(body.hold_minutes) && (body.hold_minutes as number) >= 1 && (body.hold_minutes as number) <= HOLD_MAX_MINUTES) ? undefined : issue("hold_minutes", "not_an_option", `hold_minutes is a whole number from 1 to ${HOLD_MAX_MINUTES}`),
    ...(isObject(needs)
      ? [
          ...Object.keys(needs).filter((key) => !NEEDS_FIELDS.includes(key)).map((key) => issue(`needs.${key}`, "not_allowed", `needs keeps no field ${key}: ${NEEDS_FIELDS.join(", ")}`)),
          ...(Array.isArray(needs.gpu) && needs.gpu.length
            ? needs.gpu.map((one, i) => gpuIssue(`needs.gpu[${i}]`, one))
            : [gpuIssue("needs.gpu", needs.gpu)]),
          ...imageIssues(needs.image, body.kind),
          choiceIssue("needs.isolation", needs.isolation, ISOLATION_NEEDS),
          ...sizeIssues("needs.", needs.size, needs.cpus, needs.memory_gb, typeof body.kind === "string" ? body.kind : undefined),
          volumesIssue(needs.volumes, body.kind),
        ]
      : [issue("needs", "wrong_type", `needs is an object: {${NEEDS_FIELDS.map((one) => `${one}?`).join(", ")}}`)]),
  ].filter((one): one is InputIssue => one !== undefined);
  if (issues.length) throw invalid(issues);
  const given = needs as Json;
  const order = Array.isArray(given.gpu) ? (given.gpu as GpuSpec[]).map(({ type, count }) => ({ type, count })) : undefined;
  const gpu = (order ? order[0] : given.gpu) as GpuSpec | undefined;
  return {
    kind: body.kind as string,
    ...(order ? { order } : {}),
    named: (body.provider as string | undefined) ?? "auto",
    needs: {
      ...(gpu ? { gpu: { type: gpu.type, count: gpu.count } } : {}), ...(given.image === undefined ? {} : { image: typeof given.image === "string" ? given.image : keptImageSpec(given.image as ImageSpec) }), ...(given.isolation === undefined ? {} : { isolation: given.isolation as Needs["isolation"] }), ...sizeNeeds(given.size, given.cpus, given.memory_gb),
      ...(given.volumes === undefined ? {} : { volumes: sortedVolumes(given.volumes as Record<string, string>) }),
    },
    prefer: (body.prefer as Prefer | undefined) ?? "fast",
    ...(body.region === undefined ? {} : { region: body.region as string }),
    ...(body.hold_minutes === undefined ? {} : { minutes: body.hold_minutes as number }),
    wait: body.wait !== false,
    ...(body.name === undefined ? {} : { name: body.name as string }),
    ...((limits as Json).max_seconds === undefined ? {} : { maxSeconds: (limits as Json).max_seconds as number }),
  };
}

// ---- Ranking ----

/** What a provider offers a computer of `kind` with `needs`, as its configuration the needs' image selects declares it:
 *  its isolation (its GPUs' where GPUs are asked and they say one), its GPUs (types and the most one computer has, and
 *  the images a GPU computer starts from where the provider takes no other; null for none), the images `image` may
 *  name (imageChoicesOf: the operator's here first; none, the kind's default alone), less a sized exact type's pinned
 *  image (Daytona's daytona-medium snapshot), which is a size, said under `sizes` alone, its sizes, and how its ports are
 *  guarded (its descriptor's ports, "provider_token"; null for a provider that opens none: computer-ports.ts, and for a
 *  computer that dials this server, as its descriptor's connect or its configuration's says, Modal's and Daytona's
 *  desktops: a port opens through the provider's own exec, which such a computer has none of). A held computer's claim
 *  makes its provider with no connect setting of the server's, so the configuration is all that can make it dial.
 *  `entry` as this server has it (namedImage: the image its operator names, selecting as no image does). */
function offersOf(entry: ProviderEntry | undefined, kind: ComputerSettingKind, needs: Needs): Json {
  const serving = (entry?.capabilities ?? []).filter((one) => servingRefusals(one, kind).length === 0);
  const chosen = entry ? imageChoice(entry, serving, needs.image, kind) : undefined;
  const configuration = chosen !== undefined && "configuration" in chosen ? chosen.configuration : undefined;
  const gpu = configuration?.gpu;
  const dials = entry !== undefined && dialsHere(entry, configuration?.options ?? {});
  // A sandbox's own images, where its provider takes them here: what a name is there, and whether it builds a spec.
  // None where this server refuses them (its machines dial it: descriptor.ts dialImages).
  const own = kind === "sandbox" && entry?.images?.refused === undefined ? entry?.images : undefined;
  const imaged = serving.filter((one) => one.type === undefined || one.size === undefined);
  return {
    isolation: (needs.gpu !== undefined ? gpu?.isolation : undefined) ?? configuration?.isolation ?? null,
    gpu: gpu === undefined ? null : { types: [...gpu.types], max: gpu.max, ...(gpu.isolation === undefined ? {} : { isolation: gpu.isolation }), ...(gpu.images === undefined ? {} : { images: [...gpu.images] }) },
    images: entry ? imageChoicesOf(entry, imaged, kind) : [],
    own_images: own === undefined ? null : { names: own.names, builds: own.builds },
    sizes: entry ? sizesOf(entry, kind, needs.image) : null,
    // The account's named volumes it mounts (needs.volumes), in words; null for none, and where this server refuses
    // them (its machines dial it: dialVolumes, which the router's skip names).
    volumes: configuration?.volumes?.refused === undefined ? (configuration?.volumes?.via ?? null) : null,
    ports: dials ? null : (entry?.ports ?? null),
  };
}

/** Whether a computer of `entry` made with `options` dials this server (the computer package's connectOf). A connect it
 *  doesn't know reads as exec: the provider refuses it in its own words when it is made. */
function dialsHere(entry: ProviderEntry, options: Readonly<Record<string, unknown>>): boolean {
  try {
    return connectOf(entry, options) === "dial";
  } catch {
    return false;
  }
}

/** A size as these routes answer it (snake case): how the provider gives it (`range`, sized as asked; `type`, a named
 *  size its create picks; `configuration`, an exact type with its pinned image; `default`, its own with none asked), its
 *  name where it has one, and its CPUs, memory and disk where known. Null for none known. */
function sizeJson(fit: SizeFit | undefined): Json | null {
  if (fit === undefined || (fit.name === undefined && fit.cpus === undefined && fit.memoryGb === undefined)) return null;
  return { via: fit.via, ...(fit.name === undefined ? {} : { name: fit.name }), ...(fit.cpus === undefined ? {} : { cpus: fit.cpus }), ...(fit.memoryGb === undefined ? {} : { memory_gb: fit.memoryGb }), ...(fit.diskGb === undefined ? {} : { disk_gb: fit.diskGb }) };
}

/** The hardware of this attempt. Keep structured fields for clients, with one display string
 *  for starts, reads and lists. A GPU fallback can change the model or count on the same provider. */
function hardware(gpu: GpuSpec | undefined, size: Json | null) {
  const cpu = typeof size?.cpus === "number" ? `${size.cpus} CPU` : undefined;
  const memory = typeof size?.memory_gb === "number" ? `${size.memory_gb} GB` : undefined;
  const dimensions = [cpu, memory].filter(Boolean).join(" / ");
  const accelerator = gpu ? `${gpu.count}x ${gpu.type}` : undefined;
  const text = [accelerator, dimensions].filter(Boolean).join(", ");
  return { gpu: gpu ?? null, size, size_text: text || (typeof size?.name === "string" ? size.name : null) };
}

/** Where a held computer's programs read the size it got: its size as the start answered it (sizeJson's, as JSON),
 *  written there once, by the first read that finds it up (sizeFileOnce). Inside a computer its own reads can say less (a Modal
 *  sandbox's nproc counts physical cores, its free a smaller request than its limit; a Daytona sandbox's nproc the
 *  host's), so this is the size to plan by. In the computer's home (WORK), which its programs' user owns: computerd's
 *  calls run as that user, and /etc is root's. */
export const SIZE_FILE = `${WORK}/.agentrun/size`;

/** A held computer's size (sizeJson's, or a run's label of it) as the env its commands get (computers_exec, and a
 *  call's exec.run and process.start, computer-exec.ts sizedCall):
 *  AGENTRUN_CPUS, AGENTRUN_MEMORY_MB (its memory_gb in MiB, rounded up, as a run's create asks for it), AGENTRUN_DISK_GB
 *  and AGENTRUN_SIZE (its name), each where the size says it; none for none known. */
export function sizeEnv(size: Json | null): Record<string, string> {
  if (!isObject(size)) return {};
  const env: Record<string, string> = {};
  if (typeof size.cpus === "number") env.AGENTRUN_CPUS = String(size.cpus);
  if (typeof size.memory_gb === "number") env.AGENTRUN_MEMORY_MB = String(Math.ceil(size.memory_gb * 1024));
  if (typeof size.disk_gb === "number") env.AGENTRUN_DISK_GB = String(size.disk_gb);
  if (typeof size.name === "string") env.AGENTRUN_SIZE = size.name;
  return env;
}

/** Writes computer `run`'s size (its label's, sizedOf) to SIZE_FILE on it, through its call route as the owner's call
 *  (files.write, the directories made, 0644): SIZE_FILE once written, null where no size is known or the computer
 *  refused the write (a computer whose home is elsewhere: a Windows desktop's). A refusal leaves the computer up and held: the start answers it all the same. */
async function sizeFileOf(call: Dispatch, run: RunRead): Promise<string | null> {
  const size = sizedOf(run);
  if (size === null) return null;
  const params = { path: SIZE_FILE, data: Buffer.from(`${JSON.stringify(size)}\n`).toString("base64"), parents: true, mode: 0o644 };
  const answer = await call({ method: "POST", path: `/runs/${id(run.run_id)}/computer/call`, body: { method: "files.write", params } });
  return answer.status < 400 && bodyOf(answer).ok === true ? SIZE_FILE : null;
}

/** Where what came of a computer's size file write is kept (deps.walks), under its run's id. */
const SIZE_FILE_PREFIX = "computers.size-file.";

/** Computer `run`'s size_file, written once. The first read that finds the computer up writes it (sizeFileOf): a start's
 *  answer, a retry's under its key, or a GET of a start answered 202. What came of the write is kept (deps.walks, under
 *  SIZE_FILE_PREFIX and the run), and every read after answers that with no call: each call on the computer keeps it
 *  held for its minutes again, so a client reading in a loop would hold it on. Two first reads at once both write the
 *  same bytes, and the one kept first answers both. `write` false: what was kept alone, for a computer not up. Swept
 *  once its computer has ended (sweepWalks). */
async function sizeFileOnce(call: Dispatch, deps: ComputersDeps, run: RunRead, write = true): Promise<string | null> {
  if (sizedOf(run) === null) return null;
  const key = `${SIZE_FILE_PREFIX}${run.run_id}`;
  const kept = (row: unknown): string | null | undefined => (isObject(row as Json) ? (typeof (row as Json).file === "string" ? ((row as Json).file as string) : null) : undefined);
  const had = kept(await deps.walks.get(key));
  if (had !== undefined || !write) return had ?? null;
  const file = await sizeFileOf(call, run);
  return kept(await deps.walks.putIfAbsent(key, { file })) ?? file;
}

// The commands POST /computers/held/{id}/exec started, and each process.start through its /call (server.ts), each kept (deps.walks) under its computer's run and its process's
// id: `{started_at}` once started, then with `end` once its end was kept. Its computer's release keeps the end of each
// before it lets the computer go (one still running is killed first, its end said as the release's), and a GET of one
// that finds it ended keeps it too. After the computer is gone, a task or a GET of the command reads that end, which the
// computer no longer can, for EXEC_KEEP_MS; then it is swept (sweepWalks). A computer its runner lets go, at its
// `limits.max_seconds` or its hold's idle minutes, has the end of every process its owner started kept by the runner
// first, in the run's journal (runner/held-run.ts, read through deps.runnerEnds), as long as the run is kept.
const EXEC_PREFIX = "computers.exec.";
/** How long a command's kept end is read after it was kept: a day, as an idempotency key is kept. */
export const EXEC_KEEP_MS = 24 * 60 * 60_000;
const execPrefix = (runId: string): string => `${EXEC_PREFIX}${runId}.`;
const execKey = (runId: string, processId: string): string => `${execPrefix(runId)}${processId}`;

/** Protocol calls on computer `runId` through its run's call route (POST /runs/{id}/computer/call, the caller's own):
 *  the computer's value; a computer or process it does not have is not_found, a computer let go gone. */
const runProcessCall = (call: Dispatch, runId: string): ProcessCall => async (method, params) => {
  const answer = await call({ method: "POST", path: `/runs/${id(runId)}/computer/call`, body: { method, params } });
  const body = bodyOf(answer);
  const error = isObject(body.error) ? body.error : {};
  if (answer.status === 404) throw new ExecError("not_found", String(error.message ?? `no computer ${runId}`));
  if (answer.status === 409) throw new ExecError("gone", String(error.message ?? `computer ${runId} was let go`));
  if (answer.status >= 400) throw new ExecError("failed", `${method} on ${runId}: ${String(error.message ?? answer.status)}`);
  if (body.ok === false) throw new ExecError(error.code === "not_found" ? "not_found" : "failed", `${method} on ${runId}: ${String(error.code ?? "refused")}: ${String(error.message ?? "")}`);
  return isObject(body.value) ? body.value : {};
};

// Each computer's exec gate (deps.walks, one row): the commands exec or a /call process.start started on it, and whether its release has begun.
// Every exec start and the release change this one row by compare-and-set (putIfAbsent, replaceIf), so the store orders
// them across servers: an exec recorded before the release closed the gate is one the release reads, and one after is
// refused. A row of its own per computer, so no exec of one computer waits on another's.
const GATE_PREFIX = "computers.execgate.";
const gateKey = (runId: string): string => `${GATE_PREFIX}${runId}`;
type Gate = { readonly releasing: boolean; readonly started: readonly string[] };
const gateOf = (row: unknown): Gate => {
  const value = isObject(row as Json) ? (row as Json) : {};
  return { releasing: value.releasing === true, started: Array.isArray(value.started) ? value.started.filter((one): one is string => typeof one === "string") : [] };
};

/** Computer `runId`'s gate after `change`, written by compare-and-set and read again on a lost race; undefined when
 *  `change` refused (answered undefined). `change` answering the gate it was given writes nothing. */
async function gateChange(deps: ComputersDeps, runId: string, change: (gate: Gate) => Gate | undefined): Promise<Gate | undefined> {
  const key = gateKey(runId);
  for (;;) {
    const had = await deps.walks.get(key);
    const gate = gateOf(had);
    const next = change(gate);
    if (next === undefined || next === gate) return next;
    const value = { releasing: next.releasing, started: [...next.started] };
    if (had === undefined) {
      if (JSON.stringify(await deps.walks.putIfAbsent(key, value)) === JSON.stringify(value)) return next;
    } else if (await deps.walks.replaceIf(key, had, value)) return next;
  }
}

/** Process `processId`, just started by POST /computers/held/{runId}/exec or a process.start through its /call: kept as started (its row first, then its id
 *  in the gate), so its computer's release keeps its end. When the release had closed the gate first, the process is
 *  killed (`on`, the computer's calls), its row goes, and the exec is refused (computer_not_live): no exec is answered
 *  with a process its release did not read. A computer at or past its cap (capAtOf) is let go by its runner, which closes
 *  no gate here: its exec is refused the same way, the runner taking the ends of the processes it had started. */
export async function execStarted(deps: ComputersDeps, run: RunRead, processId: string, on: ProcessCall): Promise<void> {
  const runId = run.run_id;
  const key = execKey(runId, processId);
  const capAt = capAtOf(run.labels) ?? Number.POSITIVE_INFINITY;
  await deps.walks.putIfAbsent(key, { started_at: Date.now() });
  if (await gateChange(deps, runId, (gate) => (gate.releasing || deps.now().getTime() >= capAt ? undefined : { releasing: false, started: [...gate.started, processId] }))) return;
  await killExec(on, processId).catch(() => undefined);
  const row = await deps.walks.get(key);
  if (row !== undefined && keptEnd(row) === undefined) await deps.walks.removeIf(key, row);
  const why = deps.now().getTime() >= capAt ? `reached its limits.max_seconds of ${maxSecondsOf(run.labels)} s as process ${processId} started` : `is being let go: process ${processId} started as its release began`;
  throw new ApiError("computer_not_live", `computer ${runId} ${why}, and the process was killed`);
}

/** A command's read as GET /computers/held/{id}/exec/{process_id} answers it: each stream says its data's `encoding`
 *  (base64, as a computers_call answer says its own), and `kept_until` when its kept end goes (null for none kept). */
function readAnswer(end: Json, keptUntil: number | null): Json {
  const stream = (one: unknown): Json => ({ ...(isObject(one as Json) ? (one as Json) : {}), encoding: "base64" });
  return { ...end, kept_until: keptUntil, stdout: stream(end.stdout), stderr: stream(end.stderr) };
}

/** How long a kept end is read: EXEC_KEEP_MS, or a test's timing.execKeepMs. */
const execKeepMs = (deps: ComputersDeps): number => deps.timing?.execKeepMs ?? EXEC_KEEP_MS;

/** A kept row's end, if one was kept. */
const keptEnd = (row: unknown): Json | undefined => (isObject(row as Json) && isObject((row as Json).end) ? ((row as Json).end as Json) : undefined);

/** Process `processId`'s kept end on computer `runId`, and when it goes: its row's save time plus the keep, as the sweep
 *  takes it (sweepWalks). */
async function keptOf(deps: ComputersDeps, runId: string, processId: string): Promise<{ end: Json; until: number } | undefined> {
  const key = execKey(runId, processId);
  const row = (await deps.walks.all({ prefix: key })).find((one) => one.key === key);
  const end = row && keptEnd(row.value);
  return row && end ? { end, until: row.updatedAt + execKeepMs(deps) } : undefined;
}

/** `end` kept as the end of process `processId` on computer `runId`, once: only for a command exec started (its row is
 *  there), and only its first end. A command its computer's release is killing (`killing` on its row, set before the
 *  signal) ended by the release, whoever reads that end first. */
async function keepEnd(deps: ComputersDeps, runId: string, processId: string, end: Json): Promise<void> {
  const key = execKey(runId, processId);
  const had = await deps.walks.get(key);
  if (!isObject(had as Json) || keptEnd(had) !== undefined) return;
  const endedBy = (had as Json).killing === true ? "release" : end.ended_by;
  await deps.walks.replaceIf(key, had, { ...(had as Json), end: { ...end, ended_by: endedBy } });
}

/** Process `processId` on computer `runId` marked as being killed by its computer's release, before the signal: an end
 *  read after it, by any reader, is the release's. None once its end is kept (it ended first). */
async function markKilling(deps: ComputersDeps, runId: string, processId: string): Promise<void> {
  const key = execKey(runId, processId);
  const had = await deps.walks.get(key);
  if (isObject(had as Json) && keptEnd(had) === undefined) await deps.walks.replaceIf(key, had, { ...(had as Json), killing: true });
}

/** Computer `runId`'s release begun: its exec gate closed (execStarted refuses each exec after), and the commands exec
 *  started on it before, each recorded with its row. */
async function closeGate(deps: ComputersDeps, runId: string): Promise<readonly string[]> {
  return (await gateChange(deps, runId, (gate) => (gate.releasing ? gate : { releasing: true, started: gate.started })))!.started;
}

/** Before computer `runId` is let go, the end of each command exec started on it (`started`, as the closed gate holds
 *  them) and not kept yet, read on the computer (endsBefore: one still running killed, its end said as the release's).
 *  A command the computer can't read (it is gone, or has no such process) keeps none. */
async function keepEnds(call: Dispatch, deps: ComputersDeps, runId: string, started: readonly string[]): Promise<void> {
  const open = (await Promise.all(started.map(async (processId) => (keptEnd(await deps.walks.get(execKey(runId, processId))) === undefined ? [processId] : [])))).flat();
  // Each one still running marked as the release's kill before its signal (markKilling), so any reader's end of it after
  // says the release.
  const ends = await endsBefore(runProcessCall(call, runId), open, "release", {}, (processId) => markKilling(deps, runId, processId));
  await Promise.all(Object.entries(ends).map(([processId, end]) => keepEnd(deps, runId, processId, end)));
}

/** What became of each command started on computer `runId` whose end is kept, by its release or a GET (deps.walks) or by
 *  its runner as it let the computer go at its cap or idle minutes (deps.runnerEnds): a release answer's and an ended
 *  computer's `processes`. */
async function endsOf(deps: ComputersDeps, runId: string) {
  const rows = await deps.walks.all({ prefix: execPrefix(runId) });
  const ends = new Map<string, Json>(Object.entries(await deps.runnerEnds(runId)));
  for (const row of rows) {
    const end = keptEnd(row.value);
    if (end) ends.set(row.key.slice(execPrefix(runId).length), end);
  }
  return [...ends]
    .map(([process_id, end]) => ({ process_id, argv: end.argv, started_at: end.started_at, exit_code: end.exit_code ?? null, signal: end.signal ?? null, ended_by: end.ended_by ?? null }))
    .sort((a, b) => a.process_id.localeCompare(b.process_id, "en", { numeric: true }));
}

/** The background commands to follow when the server starts or its webhook comes on. A release takes their ends itself. */
export async function startedProcesses(deps: ComputersDeps, id: string): Promise<readonly string[]> {
  const gate = gateOf(await deps.walks.get(gateKey(id)));
  return gate.releasing ? [] : gate.started;
}

// A broken client connection answers "gone" too (runChannelCall). A confirmed deletion is final.
function retryWait(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  if (error.code === "unavailable") return true;
  const failure = error.extra.details?.computer_error;
  if (!isObject(failure)) return false;
  return failure.code === "timeout" || failure.code === "unreachable" || failure.rateLimited === true
    || (failure.code === "gone" && failure.goneReason !== "provider_deleted");
}

/** Wait for just the exit, without reading argv or either output stream. Once a release or cap takes over,
 *  leave the exit to the run-end follower, which knows whether the computer killed the process. */
export async function waitForExit(deps: ComputersDeps, run: Pick<RunRead, "run_id" | "labels">, processId: string, call: ProcessCall, listening: () => boolean) {
  const id = run.run_id;
  const cap = capAtOf(run.labels) ?? Infinity;
  while (listening()) {
    const timeoutMs = Math.min(WAIT_MS, cap - Date.now());
    if (timeoutMs <= 0) return;
    let answer: Json;
    try {
      answer = await call("process.wait", { id: processId, timeoutMs });
    } catch (error) {
      if (!retryWait(error)) throw error;
      if (!listening()) return;
      await sleep(1_000);
      if (!listening() || Date.now() >= cap || (await deps.runOver(id)) !== false || gateOf(await deps.walks.get(gateKey(id))).releasing) return;
      continue;
    }
    if (Date.now() >= cap || gateOf(await deps.walks.get(gateKey(id))).releasing) return;
    if (answer.running === false) return {
      id, process_id: processId, exit_code: typeof answer.exitCode === "number" ? answer.exitCode : null,
      signal: typeof answer.signal === "string" ? answer.signal : null, ended_by: "itself",
    };
  }
}

/** GET /computers/held/{id}/exec/{process_id}: a command on the computer. Its end kept (keptOf: by its computer's
 *  release or a GET before, until when it goes; else deps.runnerEnds: by its runner as it let the computer go, kept with
 *  its run) is answered as kept, the computer gone or not; else it is read on the computer: running, or ended (and
 *  then kept, when exec started it). 404 for a process the computer does not have and with no end kept, the computer
 *  let go included. */
async function execEndAnswer(call: Dispatch, deps: ComputersDeps, runId: string, processId: string): Promise<HeldAnswer> {
  const run = await heldRunOf(call, runId);
  const answer = (end: Json, running: boolean, keptUntil: number | null): HeldAnswer => ({ status: 200, body: { id: run.run_id, process_id: processId, running, ...readAnswer(end, keptUntil) } });
  const kept = await keptOf(deps, run.run_id, processId);
  if (kept) return answer(kept.end, false, kept.until);
  // Kept by its computer's hold as it let the computer go at its cap or idle minutes (deps.runnerEnds): with its run.
  const byHold = (await deps.runnerEnds(run.run_id))[processId];
  if (byHold) return answer(byHold, false, null);
  let read: ExecRead;
  try {
    read = await readExec(runProcessCall(call, run.run_id), processId);
  } catch (error) {
    if (!(error instanceof ExecError)) throw error;
    if (error.kind === "failed") throw new ApiError("upstream_failed", error.message);
    throw new ApiError("not_found", `no process ${processId} on computer ${run.run_id}, and no end of it kept: ${error.message}`);
  }
  if (read.running) return answer(endOf(read, null), true, null);
  // Kept, when exec started it (the first end kept is the one answered); else answered as read, kept by none.
  await keepEnd(deps, run.run_id, processId, endOf(read, "itself"));
  const now = await keptOf(deps, run.run_id, processId);
  return now ? answer(now.end, false, now.until) : answer(endOf(read, "itself"), false, null);
}

/** A provider's sizes for a computer of `kind` from `image` as a pick shows them (providerSizes): the range it sizes each
 *  computer in, its named sizes (`via` as sizeJson's), its GPUs with what comes with one, and, with neither range nor
 *  names, why it takes none (`unsized`). Null for a kind that takes no size (a phone, a browser). */
function sizesOf(entry: ProviderEntry, kind: ComputerSettingKind, image: CallerImage | undefined): Json | null {
  if (!isSized(kind)) return null;
  const catalog = providerSizes(entry, kind, image === undefined ? undefined : selectingImage(entry, callerImageKey(image)));
  const bounds = (one: { least: number; most: number; whole?: boolean }): Json => ({ least: one.least, most: one.most, whole: one.whole === true });
  const range = catalog.range;
  return {
    range: range === undefined ? null : { cpus: bounds(range.cpus), memory_gb: bounds(range.memoryGb), ...(range.memoryGbPerCpu === undefined ? {} : { memory_gb_per_cpu: range.memoryGbPerCpu }) },
    types: catalog.types.map((one) => ({ name: one.name, via: one.via, cpus: one.cpus, memory_gb: one.memoryGb, ...(one.diskGb === undefined ? {} : { disk_gb: one.diskGb }) })),
    // Each GPU type with what comes with one GPU where the provider fixes it; null per_gpu: the range sizes it, asked beside.
    gpus: (catalog.gpus ?? []).map((one) => ({ type: one.type, max: one.max, per_gpu: one.perGpu === undefined ? null : { cpus: one.perGpu.cpus, memory_gb: one.perGpu.memoryGb, disk_gb: one.perGpu.diskGb } })),
    unsized: range === undefined && catalog.types.length === 0 ? (entry.unsized ?? "it declares no sizes to pick among") : null,
  };
}

/** A pick as these routes answer it: its numbers, where and when they were measured, how many whole days before `now` that
 *  was (age_days, shown only: it never reorders or removes a pick), its last conformance pass, and why it is demoted when
 *  the sweep measured it with no pass (a flat list price may be known even without a row); and what it offers (offersOf). */
function pickOf(pick: RoutePick, offers: Json, now: Date): Json {
  if (pick.billing !== undefined) offers = { ...offers, billing: pick.billing };
  if (pick.unmeasured) return { provider: pick.provider, unmeasured: true, in_region: false, boot_ms: null, rtt_ms: null, usd_per_hour: pick.usdPerHour ?? null, measured_from: null, measured_at: null, age_days: null, conformance_passed_at: null, demoted: null, ...offers };
  const row = pick.why;
  const measured = Date.parse(row.measuredAt);
  const ageDays = Number.isFinite(measured) ? Math.max(0, Math.floor((now.getTime() - measured) / DAY_MS)) : null;
  return { provider: pick.provider, unmeasured: false, in_region: pick.inRegion, boot_ms: row.bootMs, rtt_ms: row.rttMs ?? null, usd_per_hour: row.usdPerHour ?? null, measured_from: row.measuredFrom, measured_at: row.measuredAt, age_days: ageDays, conformance_passed_at: row.conformancePassedAt ?? null, demoted: pick.demoted ?? null, ...offers };
}

/** The size a computer of `kind` on `entry` gets for `needs`: the router's fit (`fit`) where a size is asked; else the
 *  size of the exact type its image selected (`type`, the router's setting), where it declares one; else its provider's
 *  own default, where its catalog says it: a GPU computer's, what comes with its GPUs where the provider fixes that
 *  (perGpu), else the catalog's default size where its range sizes GPU computers too, else none known; any other's, the
 *  catalog's default size. */
function gotOf(entry: ProviderEntry, kind: ComputerSettingKind, needs: Needs, fit: SizeFit | undefined, type: string | undefined): SizeFit | undefined {
  if (fit !== undefined || asksSize(needs) || !isSized(kind)) return fit;
  const typed = type === undefined ? undefined : entry.capabilities.find((one) => one.type === type)?.size;
  if (typed !== undefined) return { via: "configuration", name: type, ...typed };
  const catalog = providerSizes(entry, kind, needs.image === undefined ? undefined : selectingImage(entry, callerImageKey(needs.image)));
  const { gpu } = needs;
  if (gpu === undefined) return catalog.types.find((one) => one.via === "default");
  const per = catalog.gpus?.find((one) => one.type === gpu.type)?.perGpu;
  if (per !== undefined) return { via: "default", name: `${gpu.count}x${gpu.type}`, cpus: per.cpus * gpu.count, memoryGb: per.memoryGb * gpu.count, diskGb: per.diskGb * gpu.count };
  // A provider whose range sizes its GPU computers too (Modal) makes one asked no size at its default, as any other.
  return catalog.range === undefined ? undefined : catalog.types.find((one) => one.via === "default");
}

/** What an attempt on `entry` starts, for `needs` (offerOf, as the router read it): the image and GPUs its run names (an
 *  exact type's pinned image in place of the one asked, with the type), the CPUs and memory its create is asked for
 *  (a fitted range or named size, or minimums for a live GPU choice), and the size it gets; or why
 *  it gives none. */
function attemptOf(entry: ProviderEntry, kind: ComputerSettingKind, needs: Needs): { setting: HeldSetting; got?: SizeFit } | { reason: string } {
  const offered = offerOf({ kind, ...routeAsk(needs) }, entry);
  if ("reason" in offered) return offered;
  const { setting, size } = offered;
  const sent = sizeForCreate(entry, size, needs);
  const image = setting?.image ?? needs.image;
  const got = gotOf(entry, kind, needs, size, setting?.type);
  return {
    setting: { ...(image === undefined ? {} : { image }), ...(needs.gpu === undefined ? {} : { gpu: needs.gpu }), ...(setting === undefined ? {} : { type: setting.type }), ...sent, ...(needs.volumes === undefined ? {} : { volumes: needs.volumes }) } as HeldSetting,
    ...(got === undefined ? {} : { got }),
  };
}

function canAttempt(entry: ProviderEntry, kind: string, variants: Needs[]): boolean {
  return variants.some((needs) => !("reason" in attemptOf(entry, kind as ComputerSettingKind, needs)));
}

type Routed = { kind: string; picks: Json[]; skipped: { provider: string; reason: string; availability?: Availability }[] };

/** The router's answer for each of `kinds`: a provider is ready when Settings → Computers (GET /v2/computers, in process)
 *  lists it, no run here is refused it (its runs_refused), and a computer of it held with no agent can be had here now
 *  (deps.ready, which holds no run's folder: a vendor's sandbox serves on a server whose run folders are on its own disk,
 *  unlike an agent's run, whose `ready` the view says), else its reason is why it is skipped. Only the providers of the
 *  server's registry are ranked: a person's own paired computer is no provider to route to; and of them, only those
 *  whose configuration gives `needs`. The view's refusal, when it refuses, is passed on. */
async function routeOf(call: Dispatch, deps: ComputersDeps, kinds: readonly string[], prefer: Prefer, region: string | undefined, needs: Needs, variants: Needs[] = [needs], live: boolean | "ordered" = false): Promise<Routed[]> {
  const resolve = live ? capacityResolver(deps.capacityProvider, needs, deps.capacityDeadline) : undefined;
  const answer = await call({ method: "GET", path: "/computers" });
  if (answer.status >= 400) throw passed(answer);
  const view = bodyOf(answer) as { kinds?: { kind: string; providers?: { id: string; runs_refused?: string | null }[] }[] };
  const here = await deps.providers();
  const now = deps.now();
  return (await Promise.all(kinds.map(async (kind) => {
    const listed = new Map((view.kinds?.find((one) => one.kind === kind)?.providers ?? []).map((one) => [one.id, one]));
    const providers = here.filter((one) => one.kinds.includes(kind as ComputerSettingKind));
    // Each provider's readiness read once, before the router (which asks it as it ranks).
    const reasons = new Map(await Promise.all(providers.map(async (one): Promise<[string, string | undefined]> => {
      const shown = listed.get(one.id);
      if (!shown) return [one.id, `this server does not offer it for a ${kind} computer`];
      if (shown.runs_refused) return [one.id, workspaceNow() === undefined ? shown.runs_refused : unavailableHere(kind)];
      const said = await deps.ready({ kind, provider: one.id });
      return [one.id, "refused" in said ? said.refused : undefined];
    })));
    const ready = (provider: string): string | undefined => (reasons.has(provider) ? reasons.get(provider) : `this server does not offer it for a ${kind} computer`);
    const evidence = new Map<string, Availability>();
    if (resolve) await Promise.all(providers.map(async (entry) => {
      if (ready(entry.id) || (live === "ordered" && !canAttempt(entry, kind, variants))) return;
      // A routed minimum may select a different named machine than a direct create's defaults.
      const machine = entry.availability === "machine" && asksSize(needs) ? attemptOf(entry, kind as ComputerSettingKind, needs) : undefined;
      const fit = machine && "setting" in machine ? machine.got : undefined;
      evidence.set(entry.id, await resolve(entry, fit?.via === "type" ? fit : needs));
    }));
    const observation = (id: string) => evidence.has(id) ? { availability: evidence.get(id)! } : {};
    // Read readiness once. A start with alternatives ranks providers inside each GPU preference.
    return variants.map((needs) => {
      const livePrices = new Map<string, number>();
      const skipped = new Map<string, string>();
      if (resolve) for (const entry of providers) {
        const { row, reason } = capacityFit(entry, evidence.get(entry.id), needs);
        if (row?.usd_per_hour !== undefined) livePrices.set(entry.id, row.usd_per_hour);
        if (reason) skipped.set(entry.id, reason);
      }
      const routed = routeComputer({ kind: kind as ComputerSettingKind, prefer, ...(region === undefined ? {} : { region }), ...routeAsk(needs) }, { providers, ready: (id) => ready(id) ?? skipped.get(id) }, deps.table, { maxAgeDays: MAX_AGE_DAYS, livePrices });
      const offers = (pick: RoutePick): Json => {
        const entry = providers.find((one) => one.id === pick.provider);
        const network = networkPolicy(kind, entry, deps.boxAllow, deps.explicitNetwork === true);
        return { ...observation(pick.provider), ...offersOf(entry, kind as ComputerSettingKind, needs), network, size: sizeJson(entry ? gotOf(entry, kind as ComputerSettingKind, needs, pick.size, pick.setting?.type) : pick.size) };
      };
      return { kind, picks: routed.picks.map((pick) => pickOf(pick, offers(pick), now)), skipped: routed.skipped.map(({ provider, reason }) => ({ provider, reason, ...observation(provider) })) };
    });
  }))).flat();
}

/** GET /computers/providers: with a kind, {kind, picks, skipped}; without, {kinds: [...]}, one for each held kind. */
async function providersAnswer(call: Dispatch, deps: ComputersDeps, query: URLSearchParams): Promise<HeldAnswer> {
  const ask = providersAsk(query);
  const routed = await routeOf(call, deps, ask.kinds, ask.prefer, ask.region, ask.needs, [ask.needs], ask.live);
  return { status: 200, body: ask.single ? (routed[0] as unknown as Json) : { kinds: routed as unknown as Json[] } };
}

// ---- The walk ----

/** What an attempt's run starts: its image and GPUs, an exact type where one is picked (its pinned image the image),
 *  and the CPUs and memory (MiB) its create is asked for, where its provider sizes per call (attemptOf). */
type HeldSetting = Pick<Needs, "image" | "gpu" | "volumes"> & ({ readonly type?: never } | RouteSetting) & { readonly cpus?: number; readonly memoryMb?: number };

/** An image asked, as a start's identity holds it: a name as it is, a spec as `spec:` and its digest, never equal to a
 *  name (its built image's own included, which a later start asks by id). */
const askedImageKey = (image: CallerImage): string => (typeof image === "string" ? image : `spec:${imageSpecDigest(image)}`);

/** A held attempt's inline run. Its external id identifies the immutable setting. An exact type contributes to that
 *  id alongside its pinned image, and a size asked of the create with its CPUs and memory. The run's existing computer
 *  setting starts the pinned image, at that size (`cpus`, `memory_mb`). */
export function attemptBody(kind: string, provider: string, setting: HeldSetting, minutes: number | undefined, runId: string, labels: Record<string, string>): Json {
  const pinned = {
    ...(setting.image === undefined ? {} : { image: setting.image }), ...(setting.gpu === undefined ? {} : { gpu: { type: setting.gpu.type, count: setting.gpu.count } }),
    ...(setting.cpus === undefined ? {} : { cpus: setting.cpus }), ...(setting.memoryMb === undefined ? {} : { memory_mb: setting.memoryMb }),
    ...(setting.volumes === undefined ? {} : { volumes: { ...setting.volumes } }),
  };
  // A spec is in the identity by its digest (askedImageKey), so its env's order makes no other definition, and the name
  // of its built image asked as a name (a reuse by id) is another.
  const keyed = setting.image === undefined ? pinned : { ...pinned, image: askedImageKey(setting.image) };
  const identity = setting.type === undefined ? keyed : { ...keyed, type: setting.type };
  const digest = Object.keys(identity).length === 0 ? "" : `-${createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 12)}`;
  return {
    external: { source: HELD_SOURCE, kind: "held", id: `${kind}-${provider}${digest}`, version: DEFINITION_VERSION },
    definition: { name: `Held ${kind} on ${provider}`, instructions: HELD_INSTRUCTIONS, tools: [], computer: { kind, provider, ...pinned } },
    input: { content: HELD_INSTRUCTIONS },
    run_id: runId,
    hold: true,
    ...(minutes === undefined ? {} : { hold_minutes: minutes }),
    labels,
  };
}

/** Each walk records either the caller's limit or the server default at creation. A keyed retry compares only
 *  the caller's arguments (differs), even when the operator has changed the default since. */
export const maxSecondsOf = (labels: Record<string, unknown> | undefined): number | undefined => {
  const seconds = Number(labels?.[JOB.maxSeconds] ?? labels?.[JOB.defaultSeconds]);
  return Number.isSafeInteger(seconds) && seconds > 0 && seconds <= MAX_SECONDS ? seconds : undefined;
};
/** When a computer is let go at its cap (ms), from its walk's labels: its `limits.max_seconds` after its start (the walk's
 *  first run id's time, which every attempt of it shares); undefined for none. */
const capAtOf = (labels: Record<string, string> | undefined): number | undefined => {
  const seconds = maxSecondsOf(labels);
  const first = labels?.[WALK.first];
  return seconds === undefined || first === undefined ? undefined : uuidv7Ms(first) + seconds * 1000;
};
/** An attempt's create as a computer held with no agent (Call.agentless), with its walk's cap. */
const agentlessOf = (labels: Record<string, string>, heldUsage?: Agentless["heldUsage"], startedWith?: Agentless["startedWith"]): Agentless => {
  const at = capAtOf(labels);
  return { ...(heldUsage ? { heldUsage } : {}), ...(startedWith ? { startedWith } : {}), ...(at === undefined ? {} : { cap: { at, seconds: maxSecondsOf(labels)! } }) };
};

/** An attempt's labels: its walk's (`walk`), and the size it gets (WALK.sized) where one is known. */
function attemptLabels(walk: Record<string, string>, got: SizeFit | undefined): Record<string, string> {
  const { [WALK.sized]: _, ...labels } = walk;
  const sized = sizeJson(got);
  return sized === null ? labels : { ...labels, [WALK.sized]: JSON.stringify(sized) };
}

/** The run id of attempt `k` of the walk whose first attempt is run `first`: the first's own; each next one a UUIDv7 of
 *  the first's time, its other bits a hash of the two, so the create names it and two readers that step one walk at once
 *  make one run between them (the second's create is 409 run_exists). */
export function attemptId(first: string, k: number): string {
  if (k === 0) return first;
  const bytes = Buffer.alloc(16);
  bytes.writeUIntBE(uuidv7Ms(first), 0, 6);
  createHash("sha256").update(`${first}/${k}`).digest().copy(bytes, 6, 0, 10);
  bytes[6] = 0x70 | (bytes[6]! & 0x0f);
  bytes[8] = 0x80 | (bytes[8]! & 0x3f);
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The most characters of an Idempotency-Key here: the key the first attempt is made under adds KEY_SPACE to it, within
 *  the routes' 255. */
export const MAX_KEY = 200;

/** The space a start's keys are in on POST /runs, before the caller's key: a name between line feeds, which no HTTP
 *  header can carry (RFC 9110 field values; RFC 9113 refuses one too), so no client's Idempotency-Key is ever one of
 *  these, and only these routes' in-process call makes one. A plain POST /runs under "job" and a start under key "job"
 *  are two keys. */
export const KEY_SPACE = "\ncomputers.held\n";
const keyOf = (key: string): string => `${KEY_SPACE}${key}`;

/** Whether `run` is a computer these routes hold: it carries COMPUTER_LABEL and is held with no agent (its computer reads
 *  `held` with `agent: false`, from "starting" on), which only these routes' start makes. No other run is answered,
 *  called or let go here: an agent's held run (POST /runs with hold: true) is the /runs/{id}/computer routes'. */
const heldStart = (run: RunRead): boolean => run.labels?.[COMPUTER_LABEL.key] === COMPUTER_LABEL.value && run.computer?.held?.agent === false;
/** Whether run `run` is the first attempt of a walk (its own id in WALK.first). */
const walkFirst = (run: RunRead): boolean => heldStart(run) && run.labels?.[WALK.first] === run.run_id;
const isUp = (run: RunRead): boolean => !isTerminalStatus(run.status) && UP.has(run.computer?.held?.state ?? "");

/** Run `runId`'s read; undefined when there is none (404); any other refusal passed on. */
async function readRun(call: Dispatch, runId: string): Promise<RunRead | undefined> {
  const answer = await call({ method: "GET", path: `/runs/${id(runId)}` });
  if (answer.status === 404) return undefined;
  if (answer.status >= 400) throw passed(answer);
  return bodyOf(answer) as unknown as RunRead;
}

/** The 404 every /held/{id} route answers for a run that is not a computer these routes hold. */
const notHeld = (runId: string): ApiError => new ApiError("not_found", `no held computer ${runId}: its id is one POST /v2/computers/held answered`);

/** Run `runId` when it is a computer these routes hold (heldStart), else 404. */
export async function heldRunOf(call: Dispatch, runId: string): Promise<RunRead> {
  const run = await readRun(call, runId);
  if (!run || !heldStart(run)) throw notHeld(runId);
  return run;
}

/** A call or a command on computer `run` (heldRunOf's) at or past its cap, on `now`'s clock: refused (409
 *  computer_not_live), whether or not its runner has let it go yet, so nothing starts on it past its limits.max_seconds. */
export function refusePastCap(run: RunRead, now: number): void {
  const at = capAtOf(run.labels);
  if (at !== undefined && now >= at) throw new ApiError("computer_not_live", `computer ${run.run_id} reached its limits.max_seconds of ${maxSecondsOf(run.labels)} s and is let go: GET /v2/computers/held/${run.run_id} reads how it ended`);
}

/** A route's refusal's code. */
const codeOf = (answer: Answered): string | undefined => (bodyOf(answer).error as { code?: string } | undefined)?.code;

/** How long a start whose create under its key lost to another start's waits for that create to land. */
const SETTLE_MS = 10_000;

/** What POST /runs keeps under a start's `key`, read with AgentRun-Replay-Only: it makes nothing. */
const replayUnder = (call: Dispatch, key: string): Promise<Answered> =>
  call({ method: "POST", path: "/runs", body: {}, headers: { "idempotency-key": keyOf(key), "agentrun-replay-only": "true" } });

/** The run a start made under `key` (POST /runs with AgentRun-Replay-Only): its id, or none when no run was made under it.
 *  A create still at work under it (409 idempotency_in_progress) is read again every pollMs for settleMs (none unless
 *  given), then passed on. */
async function madeUnder(call: Dispatch, key: string, pollMs = 0, settleMs = 0): Promise<string | undefined> {
  const deadline = Date.now() + settleMs;
  for (;;) {
    const answer = await replayUnder(call, key);
    if (answer.status === 404) return undefined;
    if (answer.status === 409 && codeOf(answer) === "idempotency_in_progress" && Date.now() < deadline) {
      await sleep(pollMs);
      continue;
    }
    if (answer.status >= 400) throw passed(answer);
    return String(bodyOf(answer).run_id);
  }
}

const errorWords = (run: RunRead): string => (run.error?.code ? `${run.error.code}: ${run.error.message ?? ""}`.trim() : `the run ended ${run.status} before its computer came up`);

/** Leaves nothing of run `runId`: its computer released where one is held, the run cancelled where it has not ended, and
 *  read until it has (endMs). What was left, in words: "nothing", or the run's status when it did not end in time, or
 *  the read's refusal. */
async function letGo(call: Dispatch, runId: string, pollMs: number, endMs = END_MS): Promise<string> {
  const read = async (): Promise<RunRead | string> => {
    const answer = await call({ method: "GET", path: `/runs/${id(runId)}` });
    if (answer.status >= 400) return String((bodyOf(answer).error as { message?: string } | undefined)?.message ?? `GET /runs/${runId} answered ${answer.status}`);
    return bodyOf(answer) as unknown as RunRead;
  };
  let run = await read();
  if (typeof run === "string") return run;
  const held = run.computer?.held?.state;
  if (held !== undefined && held !== "released" && held !== "starting") await call({ method: "POST", path: `/runs/${id(runId)}/computer/release`, body: {} });
  if (!isTerminalStatus(run.status)) await call({ method: "POST", path: `/runs/${id(runId)}/cancel` });
  const deadline = Date.now() + endMs;
  while (!isTerminalStatus(run.status)) {
    if (Date.now() > deadline) return `the run still reads ${run.status}`;
    await sleep(pollMs);
    const again = await read();
    if (typeof again === "string") return again;
    run = again;
  }
  return "nothing";
}

/** Needs as words, after a computer's: " with 1 H100, image cuda, isolated by microvm or more, at least 8 CPUs and 16 GB". */
const needsWords = (needs: Needs): string => {
  const least = [needs.cpus === undefined ? "" : `${needs.cpus} CPUs`, needs.memoryGb === undefined ? "" : `${needs.memoryGb} GB`].filter(Boolean).join(" and ");
  const image = needs.image === undefined ? "" : typeof needs.image === "string" ? `, image ${needs.image}` : `, image built FROM ${needs.image.from} (${builtImageName(needs.image)})`;
  const volumes = Object.entries(needs.volumes ?? {}).map(([path, name]) => `${name} at ${path}`).join(", ");
  return `${needs.gpu ? ` with ${needs.gpu.count} ${needs.gpu.type}` : ""}${image}${needs.isolation ? `, isolated by ${needs.isolation} or more` : ""}${needs.size ? `, size ${needs.size}` : ""}${least ? `, at least ${least}` : ""}${needs.volumes === undefined ? "" : `, mounting ${volumes || "named volumes"}`}`;
};
/** A computer as words: "a sandbox on modal with 1 H100". */
const computerWords = (kind: string, provider: string, needs: Needs): string => `a ${kind} on ${provider}${needsWords(needs)}`;

/** A size asked, as its walk's label keeps it (WALK.size): {size} or {cpus, memory_gb}, in that order; none asked,
 *  undefined. Two asks of one size write one text. */
const sizeAskOf = (needs: Needs): string | undefined =>
  asksSize(needs) ? JSON.stringify({ ...(needs.size === undefined ? {} : { size: needs.size }), ...(needs.cpus === undefined ? {} : { cpus: needs.cpus }), ...(needs.memoryGb === undefined ? {} : { memory_gb: needs.memoryGb }) }) : undefined;

/** A label's JSON object, or none where it holds no object. */
const labelObject = (text: string | undefined): Json | undefined => {
  if (text === undefined) return undefined;
  try {
    const parsed = JSON.parse(text) as unknown;
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
};

/** What a walk was started for, from its run: the GPUs its run names, and its labels' image, isolation and size asked
 *  (an attempt on an exact type names that type's pinned image, so its run's image is no ask). */
function needsOf(run: RunRead): Needs {
  const labels = run.labels ?? {};
  const size = labelObject(labels[WALK.size]) ?? {};
  const gpu = run.computer?.gpu;
  const volumes = run.computer?.volumes;
  // A spec's label is its built name: the spec itself is the run's image, which the label names.
  const had = run.computer?.image;
  const image = labels[WALK.image] === undefined ? undefined : isImageSpec(had) && imageSpecIssues(had, "image").length === 0 && builtImageName(had) === labels[WALK.image] ? keptImageSpec(had) : labels[WALK.image];
  return {
    ...(gpu ? { gpu: { type: gpu.type, count: gpu.count } } : {}), ...(image === undefined ? {} : { image }), ...(labels[WALK.isolation] === undefined ? {} : { isolation: labels[WALK.isolation] as Needs["isolation"] }),
    ...sizeNeeds(typeof size.size === "string" ? size.size : undefined, typeof size.cpus === "number" ? size.cpus : undefined, typeof size.memory_gb === "number" ? size.memory_gb : undefined),
    ...(volumes === undefined ? {} : { volumes: sortedVolumes(volumes) }),
  };
}

/** The size attempt `run` got, as its label (WALK.sized) says it: null where none is known. */
export const sizedOf = (run: RunRead): Json | null => labelObject(run.labels?.[WALK.sized]) ?? null;

/** A named image (including a size's pinned snapshot), a spec with its build id, or the default image the claim
 *  resolved for this run. A provider can prepare its own image, so its descriptor alone cannot tell us the name. */
const imageOf = async (deps: ComputersDeps, run: RunRead): Promise<Json | null> => {
  const image = run.computer?.image ?? await startedImage(deps.walks, run.run_id);
  if (isImageSpec(image) && imageSpecIssues(image, "image").length > 0) return null;
  return askedImage(deps, image, run.run_id);
};

/** How a walk's first run differs from what a retry under its key asks (`kind`, `named` unless auto, `needs`), in words;
 *  undefined when it does not. Its GPUs are read off the run, the rest off its walk's labels (needsOf). */
function differs(run: RunRead, ask: StartAsk): string | undefined {
  const had: NonNullable<RunRead["computer"]> = run.computer ?? {};
  const needs = needsOf(run);
  // needs.image by its key (askedImageKey: a spec by its digest), beside its needs.volumes and the job's name and max_seconds.
  const imageKey = (image: CallerImage | undefined) => (image === undefined ? undefined : askedImageKey(image));
  const same = had.kind === ask.kind && (ask.named === "auto" || had.provider === ask.named) && imageKey(needs.image) === imageKey(ask.needs.image) && JSON.stringify(gpuPlan(run)?.order ?? [needs.gpu]) === JSON.stringify(ask.order ?? [ask.needs.gpu]) && needs.isolation === ask.needs.isolation && sizeAskOf(needs) === sizeAskOf(ask.needs)
    && JSON.stringify(needs.volumes ?? null) === JSON.stringify(ask.needs.volumes ?? null)
    && run.labels?.[JOB.name] === ask.name && run.labels?.[JOB.maxSeconds] === ask.maxSeconds?.toString();
  const job = `${run.labels?.[JOB.name] === undefined ? "" : ` named ${JSON.stringify(run.labels[JOB.name])}`}${run.labels?.[JOB.maxSeconds] === undefined ? "" : ` for at most ${run.labels[JOB.maxSeconds]} s`}`;
  return same ? undefined : `${computerWords(String(had.kind), String(had.provider), needs)}${job}`;
}

// Preserve the phase before cancellation clears the claim or the runner reports cleanup. The first
// reader wins for this attempt, including when a later request continues the walk after a restart.
const START_END_PREFIX = "computers.start-end.";
const timedOut = (ms: number) => `its computer was not up within ${ms / 1000} s; let go`;

async function timeoutOf(deps: ComputersDeps, run: RunRead, reason: string): Promise<string> {
  const phase = run.claim === null ? "waiting for a runner claim"
    : (await deps.startPhase?.(run.run_id).catch(() => undefined))?.trim().slice(0, 240) || "waiting for the runner to report the computer up";
  const outcome = `${reason} (${phase})`;
  const saved = await deps.walks.putIfAbsent(START_END_PREFIX + run.run_id, { outcome, ended_by: "start_timeout" });
  return (saved as { outcome?: string }).outcome ?? outcome;
}

async function triedOf(deps: ComputersDeps, run: RunRead, provider: string, fallback: string, left = "nothing"): Promise<Json> {
  const saved = await deps.walks.get(START_END_PREFIX + run.run_id) as { outcome?: string } | undefined;
  if (saved?.outcome) return { provider, run_id: run.run_id, outcome: saved.outcome, left };
  return letGoOf(run, provider, fallback, left);
}

// A plan can now visit the same provider twice with different hardware. Keep the request
// (including unsupported choices) for idempotency and the choice of each pick for replay.
const GPU_PLAN = "agentrun.computer.gpu-plan";
function gpuPlanLabel(order: readonly GpuSpec[], picks: number[]) {
  const value = JSON.stringify({ order: order.map(({ type, count }) => [type, count]), picks });
  if ([...value].length > MAX_LABEL_VALUE) throw invalid([issue("needs.gpu", "not_an_option", "The gpu list is too long to save for a retry. Pass fewer choices.")]);
  return value;
}

const sameGpu = (a?: GpuSpec | null, b?: GpuSpec | null) => a?.type === b?.type && a?.count === b?.count;
function gpuPlan(run: RunRead) {
  const raw = run.labels?.[GPU_PLAN];
  if (raw === undefined) return undefined;
  const data = labelObject(raw);
  const order = Array.isArray(data?.order) ? data.order.map((pair) => Array.isArray(pair) ? { type: pair[0], count: pair[1] } : null) : undefined;
  const picks = data?.picks;
  if (!Array.isArray(order) || !order.length || order.some((gpu) => gpuIssue("gpu", gpu)) ||
      !Array.isArray(picks) || picks.length !== run.labels?.[WALK.plan]?.split(" ").length ||
      picks.some((i) => !Number.isSafeInteger(i) || !order[Number(i)])) {
    throw new ApiError("computer_unavailable", "Cannot read this start's GPU choices");
  }
  return { order: order as GpuSpec[], picks: picks.map((i) => order[Number(i)] as GpuSpec) };
}

type Walk = { gpus?: GpuSpec[]; first: RunRead; kind: string; plan: string[]; attempts: RunRead[] };

/** The walk whose first attempt is run `first`, with each attempt made so far. 404 unless that run is a walk's first. */
async function walkOf(call: Dispatch, first: string): Promise<Walk> {
  const run = await readRun(call, first);
  if (!run || !walkFirst(run)) throw notHeld(first);
  const plan = (run.labels?.[WALK.plan] ?? "").split(" ").filter(Boolean);
  const gpus = gpuPlan(run)?.picks;
  const attempts = [run];
  for (let k = 1; k < plan.length; k++) {
    const next = await readRun(call, attemptId(first, k));
    if (!next) break;
    // Attempt ids count runs, not picks. A fallback may have skipped providers that became unavailable
    // after the plan was saved. Reconstruct that choice from the run, even after another restart.
    const chosen = plan.findIndex((provider, i) => i >= k && provider === next.computer?.provider && (!gpus || sameGpu(gpus[i], next.computer?.gpu)));
    if (chosen > k) {
      plan.splice(k, chosen - k);
      gpus?.splice(k, chosen - k);
    }
    attempts.push(next);
  }
  return { first: run, kind: String(run.computer?.kind ?? ""), plan, attempts, ...(gpus ? { gpus } : {}) };
}

/** Where a walk is after one step: still starting on `provider`; up, its computer the run `run`; or over, with its
 *  refusal. `tried` says what came of each attempt so far. */
/** `runId`: a starting step's attempt, where it has one to read (its image's id, askedImage). */
type Step = { state: "starting"; provider: string; tried: Json[]; runId: string; hardware: ReturnType<typeof hardware> } | { state: "up"; run: RunRead; provider: string; tried: Json[] } | { state: "over"; refusal: Error };

/** A walk's record (deps.walks, under walkKey): `at`, the attempt that is on, each one before it done for (let go, or
 *  being let go); `stopped`, let go by DELETE, so nothing more is made. A walk has none until it first moves on to a
 *  next provider or is let go: its first attempt is on. Set and removed by compare-and-set alone, so two readers or
 *  servers agree on it. It goes once the start settles where the runs say the same without it: up, or over on its
 *  last provider. When all remaining providers are skipped, the failed run alone cannot tell a later reader the walk
 *  ended. Save the tried list in `closing` while checking for a concurrent ready attempt, then in `ended` when
 *  the refusal has won. Any reader can finish this check after a restart. These records, stops and walks are swept
 *  after twice the deadline (sweepWalks), when every read finds it over from the runs and the clock alone. */
type WalkRecord = { at: number; stopped?: true; closing?: Json[]; ended?: Json[] };
const WALK_PREFIX = "computers.walk.";
export const walkKey = (first: string): string => `${WALK_PREFIX}${first}`;

async function recordOf(deps: ComputersDeps, first: string): Promise<WalkRecord | undefined> {
  const had = await deps.walks.get(walkKey(first));
  if (!isObject(had) || !Number.isSafeInteger(had.at)) return undefined;
  const at = had.at as number;
  if (had.stopped === true) return { at, stopped: true };
  if (Array.isArray(had.closing) && had.closing.every(isObject)) return { at, closing: had.closing };
  return Array.isArray(had.ended) && had.ended.every(isObject) ? { at, ended: had.ended } : { at };
}

/** Walk `first`'s record set to `next` where it still reads `had` (none: undefined): the record after, this one or the
 *  one another reader set first; undefined when it was removed meanwhile (the step is read again next time). */
async function recordSet(deps: ComputersDeps, first: string, had: WalkRecord | undefined, next: WalkRecord): Promise<WalkRecord | undefined> {
  if (had === undefined) await deps.walks.putIfAbsent(walkKey(first), next);
  else if (await deps.walks.replaceIf(walkKey(first), had, next)) return next;
  return recordOf(deps, first);
}

/** Walk `first`'s record removed where it still reads `had`: its start settled. */
async function recordDrop(deps: ComputersDeps, first: string, had: WalkRecord | undefined): Promise<boolean> {
  return had === undefined || deps.walks.removeIf(walkKey(first), had);
}

/** ComputersDeps.runOver over the store's runs, read with no caller's scope: over in a final state (ended, stopped, as a
 *  cancel leaves it, or failed), undefined for no such run. */
export const runOverIn = (runs: Pick<Runs, "get">) => async (runId: string): Promise<boolean | undefined> => {
  const row = await runs.get(runId);
  return row === undefined ? undefined : FINAL_STATES.includes(row.state);
};

/** Every walk record written more than twice its start's deadline ago removed: its start is past its deadline, so any
 *  read finds it over from its runs and the clock, a stop or not. Run before each start, so the records left are those
 *  of the starts of the last two deadlines. A size file's write kept (sizeFileOnce) as old goes once its run has ended,
 *  as does a push's files_hash (computers-push.ts). Whether a run has ended is the store's (deps.runOver), never the
 *  caller's scoped read: these rows are every workspace's, and another workspace's run reads to a caller as none. */
async function sweepWalks(deps: ComputersDeps, providers: readonly ProviderEntry[]): Promise<void> {
  // The longest walk gets the larger of the image and provider windows on every attempt.
  const longest = deps.timing?.startMs ?? Math.max(IMAGE_START_MS, ...providers.map((entry) => entry.startMs ?? 0));
  const keep = 2 * (deps.timing?.walkMs ?? MAX_TRIES * (longest + END_MS) + 60_000);
  const now = Date.now();
  // A run gone or over; a read refused another way says nothing of the run: kept for the next sweep.
  const gone = async (runId: string): Promise<boolean> => (await deps.runOver(runId).catch(() => false)) !== false;
  await sweepChoices(deps.walks, now);
  const rows = await deps.walks.all({ prefix: WALK_PREFIX });
  await Promise.all(rows.filter((row) => now - row.updatedAt > keep).map((row) => deps.walks.removeIf(row.key, row.value)));
  // A size file's write kept past the same age goes once its computer's run has ended (or reads as none): a computer
  // up that long is kept up by calls, and its next read must not write the file again. A push's files_hash goes the same
  // way (computers-push.ts, keyed by run then folder), so its next push of the same files is not answered unchanged from
  // a row of a computer gone.
  for (const prefix of [SIZE_FILE_PREFIX, PUSH_PREFIX]) {
    const files = await deps.walks.all({ prefix });
    await Promise.all(
      files.filter((row) => now - row.updatedAt > keep).map(async (row) => {
        if (await gone(row.key.slice(prefix.length).split(".")[0]!)) await deps.walks.removeIf(row.key, row.value);
      }),
    );
  }
  // The image a held computer's run started from (image-builds.ts keepStartedImage) is its answer's `image` while the
  // computer reads ended, a day after its end (ENDED_LISTED_MS). The run's end time is not read here, so the first sweep
  // that finds the run over marks the row `over`, and the row goes a day after that mark.
  // Keep the timeout reason for the same lifetime as the listed image.
  for (const prefix of [STARTED_IMAGE_PREFIX, START_END_PREFIX]) {
    const started = await deps.walks.all({ prefix });
    await Promise.all(
      started.filter((row) => now - row.updatedAt > keep).map(async (row) => {
        const over = isObject(row.value as Json) ? (row.value as { over?: unknown }).over : undefined;
        if (typeof over === "number") {
          if (now - over > ENDED_LISTED_MS) await deps.walks.removeIf(row.key, row.value);
        } else if (await gone(row.key.slice(prefix.length))) {
          await deps.walks.replaceIf(row.key, row.value, { ...(row.value as Json), over: now });
        }
      }),
    );
  }
  // A command's kept end goes EXEC_KEEP_MS after it was kept; one never kept, past the same age as a size file's, once
  // its computer's run has ended (nothing is left to read it from).
  const execs = await deps.walks.all({ prefix: EXEC_PREFIX });
  await Promise.all(
    execs.map(async (row) => {
      if (keptEnd(row.value) !== undefined) {
        if (now - row.updatedAt > execKeepMs(deps)) await deps.walks.removeIf(row.key, row.value);
        return;
      }
      if (now - row.updatedAt <= keep) return;
      if (await gone(row.key.slice(EXEC_PREFIX.length).split(".")[0]!)) await deps.walks.removeIf(row.key, row.value);
    }),
  );
  // A computer's exec gate, past the same age, once its run has ended: no exec can start on it, nor release read it.
  const gates = await deps.walks.all({ prefix: GATE_PREFIX });
  await Promise.all(
    gates.filter((row) => now - row.updatedAt > keep).map(async (row) => {
      if (await gone(row.key.slice(GATE_PREFIX.length))) await deps.walks.removeIf(row.key, row.value);
    }),
  );
}

/** Whether walk `walk`'s limits.max_seconds passed (capAtOf): no computer of it is to come up after. */
const capPassed = (walk: Walk): boolean => Date.now() >= (capAtOf(walk.first.labels) ?? Number.POSITIVE_INFINITY);

/** Whether walk `walk` is past its deadline (windowsOf from its first attempt's create, longer where it asked an image),
 *  or past its cap (capPassed). */
const late = (deps: ComputersDeps, walk: Walk): boolean => Date.now() - Date.parse(walk.first.created_at ?? "") > windowsOf(walk.first.labels, deps.timing).walkMs || capPassed(walk);

/** What words a step's refusal has, for `replay` (a retry under the start's key) or not. */
function overWords(walk: Walk, replay: boolean) {
  const words = (all: Json[]): string => all.map((one) => `${String(one.provider)} (${String(one.outcome)})`).join("; ");
  const over = (message: string, all: Json[]): Step => ({ state: "over", refusal: new ApiError("computer_unavailable", message, { details: { tried: all } }) });
  return {
    unavailable: (all: Json[]): Step => over(replay ? `the computer started with this key is let go, or never came up: ${words(all)}. A new key starts another` : `no provider started a ${walk.kind} computer: ${words(all)}`, all),
    stopped: (all: Json[]): Step => over(replay ? `the computer started with this key is let go, or never came up: ${words(all)}. A new key starts another` : `this ${walk.kind} computer was let go (DELETE /v2/computers/held/${walk.first.run_id}) before it came up: ${words(all)}`, all),
    late: (all: Json[], walkMs: number): Step => over(replay ? `the computer started with this key is let go, or never came up: ${words(all)}. A new key starts another` : `no ${walk.kind} computer came up within the start's ${walkMs / 1000} s: ${words(all)}`, all),
    capped: (all: Json[], seconds: number): Step => ({
      state: "over",
      refusal: new ApiError("computer_unavailable", `this ${walk.kind} computer's limits.max_seconds of ${seconds} s passed before it came up, so none is held: ${words(all)}${replay ? ". A new key starts another" : ""}`, { details: { tried: all, ended_by: "expired" } }),
    }),
    unconfirmed: (run: RunRead, provider: string, left: string, all: Json[]): Step => ({
      state: "over",
      refusal: new ApiError("computer_cleanup_unconfirmed", `${provider} did not start a ${walk.kind} computer and its run ${run.run_id} was not seen to end (${left}), so no other provider was tried: let it go with DELETE /v2/computers/held/${run.run_id}, or read GET /v2/computers/held`, { details: { id: run.run_id, tried: all } }),
    }),
  };
}

/** What came of an attempt let go for good: its run's error where it failed, else `outcome`, and what was left. */
const letGoOf = (run: RunRead, provider: string, outcome: string, left: string): Json => ({
  provider, run_id: run.run_id, outcome: run.status === "failed" ? errorWords(run) : outcome, ...(run.error?.code ? { code: run.error.code } : {}), ...(run.error?.details?.reason ? { reason: run.error.details.reason } : {}), left,
});

/** One step of walk `first`: its last attempt read; up, the walk is done; failed, or not up within startMs, the record
 *  moves on, the attempt is let go and the next provider's made (none left: over); ended any other way while the record
 *  is on it (cancelled, or let go after it was up), the walk is over and nothing more is made. The record ahead of the
 *  attempts made (a step stopped after it moved on) goes on from there; stopped (DELETE), or past the walk's deadline
 *  with no computer up, every attempt not ended is let go and the walk is over. An exhausted plan replays its refusal.
 *  `replay`: the words of a retry under the start's key. */
async function stepOf(call: Dispatch, deps: ComputersDeps, first: string, replay: boolean): Promise<Step> {
  let walk = await walkOf(call, first);
  const { window } = windowsOf(walk.first.labels, deps.timing);
  const record = await recordOf(deps, first);
  // A different reader may have made a fallback while the last picks were being skipped. The check must
  // use a snapshot taken after the closing record, even when this reader started before the other one.
  if (record?.closing) walk = await walkOf(call, first);
  if (record?.stopped) return endStep(call, deps, walk, replay, "stopped");
  if (record?.ended) return endStep(call, deps, walk, replay, "exhausted", record);
  const k = walk.attempts.length - 1;
  const ahead = record !== undefined && record.at > k;
  const run = walk.attempts[k]!;
  const provider = walk.plan[k]!;
  const tried = await Promise.all(walk.attempts.slice(0, k).map((one, i) => triedOf(deps, one, walk.plan[i]!, timedOut(window(walk.plan[i]!)))));
  if (!ahead && isUp(run)) {
    // Up: the runs say so without the record (a later read finds the attempt up, or let go after it was).
    // Removing this exact record and committing exhaustion compete for the same decision. A loser must
    // read the winner before returning a computer, since the winning reader may already be draining it.
    if (!(await recordDrop(deps, first, record))) return stepOf(call, deps, first, replay);
    return { state: "up", run, provider, tried: [...tried, { provider, run_id: run.run_id, outcome: "up" }] };
  }
  if (record?.closing) {
    const saved = await recordSet(deps, first, record, { at: record.at, ended: record.closing });
    if (!saved?.ended) return stepOf(call, deps, first, replay);
    return endStep(call, deps, await walkOf(call, first), replay, "exhausted", saved);
  }
  if (late(deps, walk)) return endStep(call, deps, walk, replay, "late", record);
  if (ahead) return moveOn(call, deps, walk, record!.at, replay, record);
  const over = isTerminalStatus(run.status);
  if (over && run.status !== "failed") {
    // Let go once up, or cancelled before it came up: the walk ends here, and no other provider is tried.
    await recordDrop(deps, first, record);
    return overWords(walk, replay).unavailable([...tried, { provider, run_id: run.run_id, outcome: `let go: its run ended ${run.status}`, left: "nothing" }]);
  }
  const age = Date.now() - Date.parse(run.created_at ?? "");
  // Still coming up; or released and its end on its way, read again next step.
  if (!over && (run.computer?.held?.state === "released" || !(age >= window(provider)))) return { state: "starting", provider, tried, runId: run.run_id, hardware: hardware(run.computer?.gpu, sizedOf(run)) };
  if (k + 1 >= walk.plan.length) {
    if (over) return moveOn(call, deps, walk, k + 1, replay, record);
    // Commit the reason before cancelling. As with exhausted fallbacks, a concurrent ready
    // reader can win the closing check. Otherwise a retry sees the timeout, not our cancellation.
    const closing = [...tried, { provider, run_id: run.run_id, outcome: await timeoutOf(deps, run, timedOut(window(provider))), left: "nothing" }];
    await recordSet(deps, first, record, { at: k, closing });
    return stepOf(call, deps, first, replay);
  }
  // Done for. The record moves on first, so the attempt's end (the cancel that lets it go) is never read as the walk's:
  // a reader after this one, here or on a server after this one stopped, makes the next attempt this step would have.
  const now = await recordSet(deps, first, record, { at: k + 1 });
  if (now?.stopped) return endStep(call, deps, walk, replay, "stopped");
  if (now?.ended) return overWords(walk, replay).unavailable(now.ended);
  if (now?.closing) return stepOf(call, deps, first, replay);
  if (now === undefined || now.at <= k) return { state: "starting", provider, tried, runId: run.run_id, hardware: hardware(run.computer?.gpu, sizedOf(run)) };
  return moveOn(call, deps, walk, now.at, replay, now);
}

/** Walk `walk` on to attempt `n` (its record's, `record`): attempt n - 1 let go, then attempt n made on the plan's next
 *  provider (none left: over, keeping a refusal if the remaining picks were skipped). A DELETE that stopped the walk while it was made, or its deadline passed
 *  meanwhile, lets it go at once. */
async function moveOn(call: Dispatch, deps: ComputersDeps, walk: Walk, n: number, replay: boolean, record: WalkRecord | undefined): Promise<Step> {
  const { window } = windowsOf(walk.first.labels, deps.timing);
  const pollMs = deps.timing?.pollMs ?? POLL_MS;
  const first = walk.first.run_id;
  const done = walk.attempts[n - 1]!;
  const provider = walk.plan[n - 1]!;
  const words = overWords(walk, replay);
  if (!isTerminalStatus(done.status)) await timeoutOf(deps, done, timedOut(window(provider)));
  const left = await letGo(call, done.run_id, pollMs);
  const all = await Promise.all(walk.attempts.slice(0, n).map((one, i) => triedOf(deps, one, walk.plan[i]!, timedOut(window(walk.plan[i]!)))));
  all[n - 1] = { ...all[n - 1], left };
  // Not seen to end: the record stays on the next attempt, so a later read lets this one go again and goes on.
  if (left !== "nothing") return words.unconfirmed(done, provider, left, all);
  if (n >= walk.plan.length) {
    await recordDrop(deps, first, record);
    return words.unavailable(all);
  }
  if (late(deps, walk)) return endStep(call, deps, walk, replay, "late", record);
  const providers = await deps.providers();
  const had = walk.first.computer ?? {};
  // A saved plan ranks candidates. It does not grant permission to launch them after a restart.
  for (let i = n; i < walk.plan.length; i++) {
    const next = walk.plan[i]!;
    const gpu = walk.gpus?.[i];
    const needs = { ...needsOf(walk.first), ...(gpu ? { gpu } : {}) };
    const entry = providers.find((one) => one.id === next);
    const attempt = entry ? attemptOf(entry, walk.kind as ComputerSettingKind, needs) : { reason: `this server has no provider ${next} now` };
    if ("reason" in attempt) {
      all.push({ provider: next, outcome: `not tried: ${attempt.reason}`, left: "nothing" });
      continue;
    }
    const ready = await deps.ready({ kind: walk.kind, provider: next });
    if ("refused" in ready) {
      all.push({ provider: next, outcome: `not tried: ${ready.refused}`, left: "nothing" });
      continue;
    }
    // Another reader may have finished the walk during readiness. Do not reopen its decision.
    const before = await recordOf(deps, first);
    if (before?.ended) return words.unavailable(before.ended);
    if (before?.closing) return stepOf(call, deps, first, replay);
    if (before?.stopped) return endStep(call, deps, walk, replay, "stopped");
    if (late(deps, walk)) return endStep(call, deps, walk, replay, "late", record);
    const created = await call({ method: "POST", path: "/runs", body: attemptBody(walk.kind, next, attempt.setting, had.held?.minutes, attemptId(first, n), attemptLabels(walk.first.labels ?? {}, attempt.got)), agentless: agentlessOf(walk.first.labels ?? {}, await deps.heldUsageFor?.(first), await deps.startedWith?.(first)) });
    // Its refusal as the route gave it (the run's cap, the token): the attempts before it were let go, nothing left, and
    // the walk over: a later read finds its last attempt let go. 409 run_exists: another reader made it first, the same run.
    if (created.status >= 400 && !(created.status === 409 && codeOf(created) === "run_exists")) {
      await recordDrop(deps, first, record);
      return { state: "over", refusal: passed(created) };
    }
    // Let go, or past its deadline, while it was made: the DELETE may not have seen it, so it is let go here.
    const after = await recordOf(deps, first);
    if (after?.stopped) return endStep(call, deps, await walkOf(call, first), replay, "stopped");
    if (after?.ended) return endStep(call, deps, await walkOf(call, first), replay, "exhausted", after);
    if (after?.closing) return stepOf(call, deps, first, replay);
    if (late(deps, walk)) return endStep(call, deps, await walkOf(call, first), replay, "late", after);
    return { state: "starting", provider: next, tried: all, runId: attemptId(first, n), hardware: hardware(attempt.setting.gpu, sizeJson(attempt.got)) };
  }
  // Reserve the exhaustion check against the same record a ready reader removes. If that reader
  // already won, re-read its computer. Otherwise a fresh step decides between up and ended.
  await recordSet(deps, first, record, { at: n, closing: all });
  return stepOf(call, deps, first, replay);
}

/** A walk that ends with no computer up: let go by DELETE (its record stopped, which the sweep removes), or past its
 *  deadline or its cap (its record removed here; ended_by expired for the cap). Each attempt not ended is let go (a DELETE's
 *  own work, again where it was cut short). An exhausted plan also drains a concurrent create before replaying its refusal. */
async function endStep(call: Dispatch, deps: ComputersDeps, walk: Walk, replay: boolean, why: "stopped" | "late" | "exhausted", record?: WalkRecord): Promise<Step> {
  const { window, walkMs } = windowsOf(walk.first.labels, deps.timing);
  const pollMs = deps.timing?.pollMs ?? POLL_MS;
  const seconds = why === "late" && capPassed(walk) ? maxSecondsOf(walk.first.labels) : undefined;
  const walkTimeout = why === "late" && seconds === undefined;
  const outcome = why !== "late" ? "let go" : seconds !== undefined ? `not up before its limits.max_seconds of ${seconds} s` : `not up within the start's ${walkMs / 1000} s`;
  const words = overWords(walk, replay);
  const all: Json[] = [];
  for (const [i, run] of walk.attempts.entries()) {
    const provider = walk.plan[i]!;
    if (!isTerminalStatus(run.status) && why !== "exhausted" && !isUp(run)) {
      if (walkTimeout) await timeoutOf(deps, run, outcome);
      else await deps.walks.putIfAbsent(START_END_PREFIX + run.run_id, { ended_by: why === "stopped" ? "release" : "expired" });
    }
    const left = isTerminalStatus(run.status) ? "nothing" : await letGo(call, run.run_id, pollMs);
    if (i < walk.attempts.length - 1 && left === "nothing") all.push(await triedOf(deps, run, provider, timedOut(window(provider))));
    else if (walkTimeout) all.push(await triedOf(deps, run, provider, outcome, left));
    else all.push(letGoOf(run, provider, outcome, left));
    if (left !== "nothing") return words.unconfirmed(run, provider, left, all);
  }
  if (record?.ended) return words.unavailable(record.ended);
  if (why === "stopped") return words.stopped(all);
  await recordDrop(deps, walk.first.run_id, record);
  return seconds !== undefined ? words.capped(all, seconds) : words.late(all, walkMs);
}

/** Why a computer was let go, as its run's hold says it (computer-held.ts heldIn `why`, computer-held-routes.ts
 *  heldField): by DELETE (`release`), by a cancel of its run (POST /runs/{id}/cancel: `cancel`), at its
 *  `limits.max_seconds` (`expired`), with no call for its hold_minutes (`idle`), or with the runner that held it (`lost`). */
const ENDED_BY: Readonly<Record<string, string>> = { release: "release", cancel: "cancel", cap: "expired", timeout: "idle", lost: "lost" };

/** Whether computer `run` was let go: its run ended, or its hold reads released. */
const isEnded = (run: RunRead): boolean => isTerminalStatus(run.status) || run.computer?.held?.state === "released";

/** When computer `run` is let go if nothing else lets it go first: its hold's until (when no call comes for its minutes),
 *  or its cap's time (capAtOf) where that is sooner. Null once it was let go. The held computer's answers and its run's
 *  record (computer-held-routes.ts runComputerRead) both name it. */
export function untilOf(run: RunRead): string | null {
  const held = run.computer?.held?.until;
  const cap = capAtOf(run.labels);
  if (isEnded(run) || held === undefined) return held ?? null;
  return cap !== undefined && cap < Date.parse(held) ? new Date(cap).toISOString() : held;
}

/** What every answer of computer `run` says of it beside what it got: its name (null for none), its effective `limits` and
 *  fixed `expires_at`, its age (age_s: whole seconds from its run's making to now while it is held, to its run's
 *  end once it ended, so a read a day later says how long it lived) and its GPU-seconds (gpu_seconds:
 *  for each computer its run made, from its provider's create to its proven delete, or to now while none is, times the
 *  GPUs it was made with; whole seconds, 0 for none: live while it is held, final once it was deleted). Read from the
 *  computers' intervals (deps.intervals), the time the provider bills, never the run's own times. `starting`: `run` is
 *  the first attempt of a walk still on its way, whose age runs to now whatever came of that attempt. */
async function jobOf(deps: ComputersDeps, run: RunRead, starting = false): Promise<Json> {
  const now = deps.now().getTime();
  const made = Date.parse(run.created_at ?? "");
  // A hold read released before its run's end lands has no end yet: its age runs to now until it does.
  const end = Date.parse(run.ended_at ?? "");
  const upTo = !starting && isEnded(run) && Number.isFinite(end) ? end : now;
  const seconds = maxSecondsOf(run.labels);
  const expires = capAtOf(run.labels);
  const gpuMs = (await deps.intervals(run.run_id)).reduce((sum, one) => sum + Math.max(0, (one.endedAt ?? now) - one.startedAt) * (one.gpuCount ?? 0), 0);
  return {
    name: run.labels?.[JOB.name] ?? null,
    limits: seconds === undefined ? null : { max_seconds: seconds },
    expires_at: expires === undefined ? null : new Date(expires).toISOString(),
    age_s: Number.isFinite(made) ? Math.max(0, Math.floor((upTo - made) / 1000)) : null,
    gpu_seconds: Math.round(gpuMs / 1000),
  };
}

/** A computer let go, as every read of it says it: state "ended", why (ended_by: ENDED_BY's, null where its hold does not
 *  say), and what became of each command started on it whose end is kept (processes: endsOf). */
const endedOf = async (deps: ComputersDeps, run: RunRead): Promise<Json> => ({ state: "ended", ended_by: ENDED_BY[run.computer?.held?.why ?? ""] ?? null, processes: await endsOf(deps, run.run_id) });

/** A computer up as a start answers it: its id, provider and kind, when it is let go if no call comes or at its cap
 *  (untilOf), what it got as its run reads it (image, gpu: null for the kind's default image, for no GPU), its size and
 *  where on it its programs read that (size_file: SIZE_FILE, written by the first read that finds it up, sizeFileOnce;
 *  null for none), its name, limits, age and GPU-seconds (jobOf), why it was picked, and what was tried. */
const upAnswer = async (call: Dispatch, deps: ComputersDeps, at: Extract<Step, { state: "up" }>, kind: string, why: Json | string | null): Promise<Json> => {
  const had = at.run.computer;
  return { id: at.run.run_id, provider: at.provider, kind, network: await launchNetwork(deps, at.run.run_id), until: untilOf(at.run), image: await imageOf(deps, at.run), ...hardware(had?.gpu, sizedOf(at.run)), size_file: await sizeFileOnce(call, deps, at.run), ...(await jobOf(deps, at.run)), why, tried: at.tried };
};
/** A walk still starting, as a 202 answers it: its id (the first attempt's run, read with GET /computers/held/{id}), the
 *  image it asked as imageOf says it (askedImage: a spec's id null until the try's claim has it; null for none), and its
 *  name, limits, age and GPU-seconds (jobOf, its first attempt's run's: a computer being made may be paid for), its age
 *  from the start to now, though that attempt failed and ended. */
const startingAnswer = async (deps: ComputersDeps, first: RunRead, kind: string, needs: Needs, at: Extract<Step, { state: "starting" }>): Promise<Json> => ({ id: first.run_id, kind, state: "starting", provider: at.provider, network: await launchNetwork(deps, at.runId), image: await askedImage(deps, needs.image, at.runId), ...at.hardware, ...(await jobOf(deps, first, true)), tried: at.tried });

/** An image asked as imageOf answers it: a name, itself; a spec, its FROM ref and the image run `runId`'s claim started
 *  from (image-builds.ts startedImage), never the shared pin, which another account's build or a heal moves: null until
 *  that claim has it (a first build takes minutes), and for a walk still starting (no run to read); null for none asked. */
async function askedImage(deps: ComputersDeps, image: CallerImage | undefined, runId: string | undefined): Promise<Json | null> {
  if (image === undefined) return null;
  if (typeof image === "string") return { ref: image, id: image };
  return { ref: image.from, id: (runId === undefined ? undefined : await startedImage(deps.walks, runId)) ?? null };
}

/** Steps walk `first` every pollMs until it ends: 201 with its computer up, or its refusal. */
async function untilDone(call: Dispatch, deps: ComputersDeps, first: string, kind: string, whyOf: (provider: string, gpu?: GpuSpec | null) => Json | string | null, replay: boolean): Promise<HeldAnswer> {
  const pollMs = deps.timing?.pollMs ?? POLL_MS;
  for (;;) {
    const at = await stepOf(call, deps, first, replay);
    if (at.state === "up") return { status: 201, body: await upAnswer(call, deps, at, kind, whyOf(at.provider, at.run.computer?.gpu)), ...(replay ? { headers: { "idempotent-replayed": "true" } } : {}) };
    if (at.state === "over") throw at.refusal;
    await sleep(pollMs);
  }
}

/** A retry under a start's key: the walk run `made` is the first of, read and stepped (`wait`: until it ends), its
 *  answers marked replayed. A run that is no walk's first, or a walk of another computer than `ask`, is refused. */
async function replayAnswer(call: Dispatch, deps: ComputersDeps, made: string, ask: StartAsk, heldUsage?: Agentless["heldUsage"]): Promise<HeldAnswer> {
  const run = await readRun(call, made);
  if (!run) throw notHeld(made);
  // A run no start made is never taken for one: answered, it would be let go once it did not read held.
  if (!walkFirst(run)) throw new ApiError("idempotency_mismatch", `the run under this key, ${made}, is no computer a start holds, so it was left as it is: send a new key for a computer`, { details: { id: made } });
  if ((await deps.heldUsageFor?.(made))?.digest !== heldUsage?.digest) {
    throw new ApiError("idempotency_mismatch", "This key started a different held computer request.", { details: { id: made } });
  }
  const other = differs(run, ask);
  const job = `${ask.name === undefined ? "" : ` named ${JSON.stringify(ask.name)}`}${ask.maxSeconds === undefined ? "" : ` for at most ${ask.maxSeconds} s`}`;
  if (other !== undefined) throw new ApiError("idempotency_mismatch", `this key started ${other}, not ${ask.named === "auto" ? `a ${ask.kind} computer${needsWords(ask.needs)}` : computerWords(ask.kind, ask.named, ask.needs)}${job}: send a new key for another computer`, { details: { id: made } });
  if (!ask.wait) {
    const at = await stepOf(call, deps, made, true);
    if (at.state === "over") throw at.refusal;
    return at.state === "up" ? { status: 201, body: await upAnswer(call, deps, at, ask.kind, "replayed"), headers: { "idempotent-replayed": "true" } } : { status: 202, body: await startingAnswer(deps, run, ask.kind, ask.needs, at), headers: { "idempotent-replayed": "true" } };
  }
  return untilDone(call, deps, made, ask.kind, () => "replayed", true);
}

/** POST /computers/held: a computer of the kind asked, from the best provider here that gives what is needed, or the one
 *  named. A retry under `key` answers the walk its first call made, starting none. */
async function startAnswer(call: Dispatch, deps: ComputersDeps, body: Json, key: string | undefined, trustedLive?: boolean): Promise<HeldAnswer> {
  const ceiling = deps.maxSeconds ?? DEFAULT_SECONDS;
  // When disabled, the original closed field list still rejects both fields.
  let heldUsage: Agentless["heldUsage"];
  if (trustedLive !== undefined && ("host_scope" in body || "features" in body)) {
    if (!trustedLive) throw new ApiError("forbidden", "Only a server token without AgentRun-Caller can request live usage.");
    const { host_scope, features, ...start } = body;
    const hostScope = hostScopeOf(host_scope);
    if (hostScope?.kind !== "held_computer") throw invalid([issue("host_scope", "wrong_type", "Send a held_computer scope with source, id and text version.")]);
    if (!isObject(features) || Object.keys(features).length !== 1 || features.live_usage_v1 !== true) {
      throw invalid([issue("features", "wrong_type", "Send only live_usage_v1 set to true.")]);
    }
    if (key === undefined) throw invalid([issue("Idempotency-Key", "missing", "Live usage requires an Idempotency-Key header.")]);
    heldUsage = { hostScope, digest: createHash("sha256").update(canonical(body)).digest("hex") };
    body = start;
  }
  const ask = startAsk(body);
  if (key !== undefined && (key.length < 1 || key.length > MAX_KEY)) throw new ApiError("bad_request", `Idempotency-Key is 1 to ${MAX_KEY} characters`);
  const providers = await deps.providers();
  await sweepWalks(deps, providers);

  // A retry: the walk the first call made under the key, read and stepped until it ends. Nothing new is made, so the
  // server's limit now (lowered since, say) does not refuse it: the walk keeps the deadline it was made with.
  const made = key === undefined ? undefined : await madeUnder(call, key);
  if (made !== undefined) return replayAnswer(call, deps, made, ask, heldUsage);
  if (ask.maxSeconds !== undefined && ask.maxSeconds > ceiling) throw invalid([secondsIssue(ceiling)]);

  // Volumes a computer here mounted before are on their provider: the start is that provider's alone. Each name is the
  // caller's own (volume-owner.ts): another owner's volume of the name is another volume.
  const owner = ownerNow();
  const home = ask.needs.volumes === undefined ? undefined : await volumesHome(deps, ask, owner);
  const named = home ?? ask.named;
  // Check the saved request bound before expanding it against the registry.
  if (ask.order) gpuPlanLabel(ask.order, []);
  const variants = ask.order ? ask.order.map((gpu) => ({ ...ask.needs, gpu })) : [ask.needs];
  const distinct = variants.filter((one, i) => variants.findIndex((other) => sameGpu(other.gpu, one.gpu)) === i);
  const candidates: { provider: string; why: Json | "named" | "volumes"; needs: Needs; availability?: Availability }[] = [];
  const requested = distinct.map(needsWords).join(" or");
  if (named === "auto") {
    const ranked = await routeOf(call, deps, [ask.kind], ask.prefer, ask.region, ask.needs, distinct, ask.order ? "ordered" : false);
    for (const [i, route] of ranked.entries()) {
      for (const pick of route.picks.slice(0, MAX_TRIES)) {
        // Once a volume has a home no fallback may mount that name on another provider.
        if (ask.needs.volumes && candidates.length && candidates[0]!.provider !== pick.provider) continue;
        candidates.push({ provider: String(pick.provider), why: pick, needs: distinct[i]!, ...(pick.availability ? { availability: pick.availability as Availability } : {}) });
        if (ask.needs.volumes) break;
      }
    }
    if (!candidates.length) {
      const skipped = ranked.flatMap((route) => route.skipped);
      const message = skipped.some((one) => one.reason === PHONE_IN_USE) ? PHONE_IN_USE : `no provider can give a ${ask.kind} computer${requested} here`;
      const reasons = [...new Set(skipped.filter((s) => s.availability?.source === "vendor").map((s) => s.reason))];
      throw new ApiError("computer_unavailable", [message, ...reasons].join(". "), { details: { skipped } });
    }
  } else {
    // Named: check the offer, a known session limit and the same workspace readiness as discovery. In a workspace
    // (a backend's tenant), only a provider of the server's held list: never an operator's paired computer (cmp-...) or
    // any other name its run would resolve on the server's own, refused before anything is made.
    const entry = providers.find((one) => one.id === named);
    if (!entry && workspaceNow() !== undefined) throw invalid([issue("provider", "not_an_option", `${named} is not one of this server's providers for a held computer: in a workspace one starts on a provider GET /v2/computers/providers lists alone, or on auto`)]);
    const refusals: string[] = [];
    const resolve = ask.order && entry ? capacityResolver(deps.capacityProvider, ask.needs, deps.capacityDeadline) : undefined;
    if (workspaceNow() !== undefined || entry?.ledger?.sessionLimitEnv || resolve) {
      const ready = await deps.ready({ kind: ask.kind, provider: named });
      if ("refused" in ready && ready.refused === PHONE_IN_USE) throw new ApiError("computer_unavailable", ready.refused, { details: { provider: named, reason: "capacity" } });
      if ("refused" in ready && workspaceNow() !== undefined) throw invalid([issue("provider", "not_an_option", ready.refused)]);
      if ("refused" in ready && resolve) throw new ApiError("computer_unavailable", ready.refused);
    }
    const availability = entry && resolve && canAttempt(entry, ask.kind, distinct) ? await resolve(entry) : undefined;
    for (const needs of distinct) {
      const offered = entry && attemptOf(entry, ask.kind as ComputerSettingKind, needs);
      if (offered && "reason" in offered) refusals.push(offered.reason);
      else {
        const reason = entry && capacityFit(entry, availability, needs).reason;
        if (reason) refusals.push(reason);
        else candidates.push({ provider: named, why: home === undefined ? "named" : "volumes", needs, ...(availability ? { availability } : {}) });
      }
    }
    if (!candidates.length) {
      const reason = [...new Set(refusals)].join(". ");
      throw new ApiError("computer_unavailable", `${named} can't give a ${ask.kind} computer${requested}: ${reason}`, { details: { provider: named, reason } });
    }
  }
  const first = uuidv7();
  const plan = candidates.map((one) => one.provider);
  const windows = plan.map((id) => providers.find((entry) => entry.id === id)?.startMs ?? START_MS);
  if (ask.order && ([...plan.join(" ")].length > MAX_LABEL_VALUE || windows.join(" ").length > MAX_LABEL_VALUE)) throw invalid([issue("needs.gpu", "not_an_option", "This gpu list has too many matching providers. Pass fewer choices or name a provider.")]);
  const sizeAsk = sizeAskOf(ask.needs);
  const labels: Record<string, string> = {
    ...(ask.order ? { [GPU_PLAN]: gpuPlanLabel(ask.order, candidates.map((one) => variants.indexOf(one.needs))) } : {}),
    [COMPUTER_LABEL.key]: COMPUTER_LABEL.value, [WALK.first]: first, [WALK.plan]: plan.join(" "), [WALK.route]: named === "auto" ? ask.prefer : "named",
    ...(windows.some((ms) => ms !== START_MS) ? { [WALK.windows]: windows.join(" ") } : {}),
    ...(ask.region === undefined ? {} : { [WALK.region]: ask.region }), ...(ask.needs.isolation === undefined ? {} : { [WALK.isolation]: ask.needs.isolation }),
    // A spec by its built name (its digest's): the label holds a line, and needsOf reads the spec back off the run.
    ...(ask.needs.image === undefined ? {} : { [WALK.image]: callerImageKey(ask.needs.image) }), ...(sizeAsk === undefined ? {} : { [WALK.size]: sizeAsk }),
    ...(ask.name === undefined ? {} : { [JOB.name]: ask.name }),
    ...(ask.maxSeconds === undefined ? { [JOB.defaultSeconds]: String(ceiling) } : { [JOB.maxSeconds]: String(ask.maxSeconds) }),
  };
  // The first provider's own setting for the needs (its exact type and pinned image, its size), as the router read it.
  // A named provider this server has none of starts what was asked, and its run refuses it in its words.
  const entry = providers.find((one) => one.id === plan[0]);
  const initial = candidates[0]!.needs;
  const attempt = entry ? attemptOf(entry, ask.kind as ComputerSettingKind, initial) : undefined;
  if (attempt && "reason" in attempt) throw new ApiError("computer_unavailable", `${plan[0]} can't give a ${ask.kind} computer${needsWords(ask.needs)}: ${attempt.reason}`, { details: { provider: plan[0], reason: attempt.reason } });
  const setting: HeldSetting = attempt?.setting ?? { ...(ask.needs.image === undefined ? {} : { image: ask.needs.image }), ...(initial.gpu === undefined ? {} : { gpu: initial.gpu }) };
  let created: Answered;
  try {
    // The volumes reserved for this start (keepVolumes' marks, by its first run's id), then its first create: whatever
    // fails, every mark it put is cleared (settleVolumes takes off its own alone), one that stopped part way included.
    if (ask.needs.volumes !== undefined) await keepVolumes(deps, owner, ask.needs.volumes, candidates[0]!.provider, first, deps.now().getTime());
    if (ask.order) await Promise.all(candidates.map(async ({ provider, needs, availability }, index) => {
      const selected = providers.find((one) => one.id === provider);
      if (!availability || !selected?.gpuShapes) return;
      const { row } = capacityFit(selected, availability, needs);
      if (row) await saveChoice(deps.walks, attemptId(first, index), provider, row, availability.read_at);
    }));
    created = await call({ method: "POST", path: "/runs", body: attemptBody(ask.kind, plan[0]!, setting, ask.minutes, first, attemptLabels(labels, attempt?.got)), agentless: agentlessOf(labels, heldUsage), ...(key === undefined ? {} : { headers: { "idempotency-key": keyOf(key) } }) });
  } finally {
    // Its run made (or not): it mounts the volumes from now on as a computer not ended, which a delete reads.
    if (ask.needs.volumes !== undefined) await settleVolumes(deps, owner, ask.needs.volumes, first);
  }
  if (created.status >= 400) {
    // Another start under the key made its walk first (each minted a first run of its own, so the bodies differ): this
    // start answers that walk, as a retry does, once its create has landed. A run under the key no start made is
    // refused there.
    const code = codeOf(created);
    const won = key !== undefined && (code === "idempotency_mismatch" || code === "idempotency_in_progress") ? await madeUnder(call, key, deps.timing?.pollMs ?? POLL_MS, SETTLE_MS) : undefined;
    if (won !== undefined) return replayAnswer(call, deps, won, ask, heldUsage);
    throw passed(created);
  }
  const whyOf = (provider: string, gpu?: GpuSpec | null): Json | string => candidates.find((one) => one.provider === provider && (!ask.order || sameGpu(one.needs.gpu, gpu)))?.why ?? "named";
  if (!ask.wait) {
    const made: RunRead = { run_id: first, status: "queued", created_at: new Date(uuidv7Ms(first)).toISOString(), labels, ...(initial.gpu ? { computer: { gpu: initial.gpu } } : {}) };
    return { status: 202, body: await startingAnswer(deps, made, ask.kind, ask.needs, { state: "starting", provider: plan[0]!, tried: [], runId: first, hardware: hardware(setting.gpu, sizeJson(attempt?.got)) }), headers: { location: `/v2/computers/held/${first}` } };
  }
  return untilDone(call, deps, first, ask.kind, whyOf, false);
}

/** A held computer as GET /computers/held/{id} answers it: its size_file sizeFileOnce's, written by this read when it
 *  is the first to find the computer up (a start answered 202), never for one not up; its name, limits, age and
 *  GPU-seconds (jobOf); and once it was let go, state "ended", why and its commands' ends (endedOf). */
const readOf = async (call: Dispatch, deps: ComputersDeps, run: RunRead): Promise<Json> => ({
  id: run.run_id, provider: run.computer?.provider ?? null, network: await launchNetwork(deps, run.run_id), kind: run.computer?.kind ?? null, state: run.computer?.held?.state ?? null, ended_by: null,
  until: untilOf(run), image: await imageOf(deps, run), ...hardware(run.computer?.gpu, sizedOf(run)), size_file: await sizeFileOnce(call, deps, run, isUp(run)), ...(await jobOf(deps, run)), run_status: run.status,
  ...(isEnded(run) ? await endedOf(deps, run) : {}),
});

/** Whether computer `run` came up and was let go: ended, its hold saying why it went (a release, a cancel of its run, its
 *  cap, its idle minutes, a lost or failed run: computer-held-routes.ts heldField), which only a hold that came up does.
 *  An attempt that never came up says none, even one whose provider made it a computer it never connected to (an
 *  interval proves its create, not that it was ready): its start goes on to the next provider. */
const cameUpAndWent = (run: RunRead): boolean => isEnded(run) && run.computer?.held?.why !== undefined;

/** A released computer's webhook data. Only closed provider intervals give final usage. A failed start
 *  never held a computer, even when the provider recorded an interval. */
export async function computerEnd(deps: ComputersDeps, run: RunRead) {
  if (!heldStart(run) || !cameUpAndWent(run)) return;
  const id = run.run_id;
  const intervals = await deps.intervals(id);
  const known = intervals.length > 0 && intervals.every((one) => one.endedAt !== null);
  const seconds = (gpu: boolean) => Math.round(intervals.reduce((sum, one) =>
    sum + Math.max(0, one.endedAt! - one.startedAt) * (gpu ? one.gpuCount ?? 0 : 1), 0) / 1000);
  return {
    released: { id, provider: run.computer?.provider ?? null, ended_by: ENDED_BY[run.computer!.held!.why!],
      ...(known ? { gpu_seconds: seconds(true), compute_seconds: seconds(false) } : {}) },
    processes: await endsOf(deps, id),
  };
}

/** GET /computers/held/{id}: the computer's read. A walk's first run is stepped once first: while the walk starts, 202
 *  with where it is; once up, its computer's read (`id` the run of the provider it came up on) with `tried`; once over,
 *  its refusal. A walk whose computer came up and was let go reads as that computer, ended. */
async function getAnswer(call: Dispatch, deps: ComputersDeps, runId: string): Promise<HeldAnswer> {
  const run = await heldRunOf(call, runId);
  if (!walkFirst(run)) return { status: 200, body: await readOf(call, deps, run) };
  const last = (await walkOf(call, runId)).attempts.at(-1)!;
  if (cameUpAndWent(last)) return { status: 200, body: await readOf(call, deps, last) };
  const at = await stepOf(call, deps, runId, false);
  if (at.state === "over") throw at.refusal;
  if (at.state === "starting") return { status: 202, body: await startingAnswer(deps, run, String(run.computer?.kind ?? ""), needsOf(run), at) };
  return { status: 200, body: { ...(await readOf(call, deps, at.run)), tried: at.tried } };
}

/** A computer that came up names its own reason. An attempt let go while starting has no hold
 *  entry, and the run alone calls a timeout, cap and explicit release the same cancellation. */
async function listedEnd(deps: ComputersDeps, run: RunRead): Promise<string> {
  const why = ENDED_BY[run.computer?.held?.why ?? ""];
  if (why) return why;
  const end = await deps.walks.get(START_END_PREFIX + run.run_id);
  if (isObject(end) && typeof end.ended_by === "string") return end.ended_by;
  return run.status === "cancelled" ? "cancel" : "start_failed";
}

/** GET /computers/held?lookup_only=<key>: the first run a start made under its Idempotency-Key in the caller's workspace,
 *  as `id`, whether it is up or has ended; releasing it lets the whole walk go (releaseAnswer). It reads and nothing
 *  else: replayAnswer, sweepWalks and stepOf can each move a walk on to another provider. No run under the key is 404
 *  with details.reason no_start_under_key, the only answer that says there is none; a first run since deleted is a 404
 *  with another reason and its id, whatever the key made later; a create at work is 409. */
async function lookupAnswer(call: Dispatch, deps: ComputersDeps, key: string, alone: boolean): Promise<HeldAnswer> {
  if (workspaceNow() === undefined || !alone || key.length < 1 || key.length > MAX_KEY || key.trim() !== key || /[\x00-\x1f\x7f]/.test(key)) {
    throw invalid([issue("lookup_only", "not_allowed", `lookup_only is a workspace's, given as the only parameter: a start's Idempotency-Key, 1 to ${MAX_KEY} characters with no space at either end`)]);
  }
  const deleted = (made?: string) => new ApiError("not_found", "the held computer started under this key was deleted", { details: { reason: RUN_DELETED, ...(made === undefined ? {} : { id: made }) } });
  const replay = await replayUnder(call, key);
  const made = replay.status < 400 ? String(bodyOf(replay).run_id) : undefined;
  const read = made === undefined ? undefined : await call({ method: "GET", path: `/runs/${id(made)}` });
  // Read after the run: a delete writes it in the transaction that takes the run away, so a run read before one stands.
  const mark = await deps.walks.get(heldKeyUsed(runOriginOf(keyOf(key))));
  if (mark !== undefined) throw deleted(isObject(mark) && typeof mark.run === "string" ? mark.run : undefined);
  if (made === undefined || !read) {
    if (replay.status === 404) throw new ApiError("not_found", "no held computer was started under this key", { details: { reason: "no_start_under_key" } });
    throw passed(replay);
  }
  // Gone with no mark: deleted by a server from before the mark.
  if (read.status === 404 || read.status === 410) throw deleted(made);
  if (read.status >= 400) throw passed(read);
  if (!walkFirst(bodyOf(read) as unknown as RunRead)) throw notHeld(made);
  return { status: 200, body: { computers: [], id: made } };
}

/** GET /computers/held: the computers these routes started that are still held, and those let go in the last day (GET
 *  /runs by their label, or by their name's with `name`, then GET /runs/{id} for each): each one's id, provider, kind,
 *  state (waiting while it is up for calls; ended once let go, with ended_by), until, size, name, limits, age_s and
 *  gpu_seconds (jobOf), so a client that lost its ids finds what ran and its GPU-seconds, including attempts that never came up. */
async function listAnswer(call: Dispatch, deps: ComputersDeps, query: URLSearchParams): Promise<HeldAnswer> {
  const key = query.get("lookup_only");
  if (key !== null) return lookupAnswer(call, deps, key, query.size === 1);
  const name = query.get("name") ?? undefined;
  const bad = nameIssue("name", name);
  if (bad) throw invalid([bad]);
  const now = deps.now().getTime();
  const held: Json[] = [];
  // GET /runs pages by offset: a start made between two pages pushes the last row of one onto the next, so a run is
  // read once by its id.
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const label = name === undefined ? `${COMPUTER_LABEL.key}:${COMPUTER_LABEL.value}` : `${JOB.name}:${name}`;
    const answer = await call({ method: "GET", path: "/runs", query: { label, limit: 100, ...(cursor ? { cursor } : {}) } });
    if (answer.status >= 400) throw passed(answer);
    const page = bodyOf(answer) as { runs?: RunRead[]; next_cursor?: string | null };
    // A run listed carries no computer field: each one not ended, or ended within the day, is read for its hold.
    for (const listed of page.runs ?? []) {
      if (seen.has(listed.run_id)) continue;
      if (isTerminalStatus(listed.status) && !(now - Date.parse(listed.ended_at ?? listed.created_at ?? "") <= ENDED_LISTED_MS)) continue;
      seen.add(listed.run_id);
      const run = await readRun(call, listed.run_id).catch(() => undefined);
      const state = run?.computer?.held?.state;
      // Only a computer these routes hold (heldStart): an agent's held run carrying their label is not one.
      if (!run || !heldStart(run) || state === undefined) continue;
      held.push({
        id: run.run_id, provider: run.computer?.provider ?? null, network: await launchNetwork(deps, run.run_id), kind: run.computer?.kind ?? null, state, ended_by: null, until: untilOf(run), image: await imageOf(deps, run), ...hardware(run.computer?.gpu, sizedOf(run)), ...(await jobOf(deps, run)),
        ...(isEnded(run) ? { state: "ended", ended_by: await listedEnd(deps, run) } : {}),
      });
    }
    cursor = page.next_cursor ?? undefined;
  } while (cursor);
  return { status: 200, body: { computers: held } };
}

/** DELETE /computers/held/{id}: lets the computer go (POST /runs/{id}/computer/release) and waits until its hold reads
 *  released and its run has ended (releaseMs); the computer is deleted with the run's end. {id, released: true,
 *  run_status}: "cancelled" for a held computer (its agent never started), still "queued" only when its end did not land
 *  in time. One already let go answers released too. A walk's first run, or an attempt of a walk still coming up, lets
 *  the whole start go (stopAnswer). */
async function releaseAnswer(call: Dispatch, deps: ComputersDeps, runId: string): Promise<HeldAnswer> {
  const pollMs = deps.timing?.pollMs ?? POLL_MS;
  const releaseMs = deps.timing?.releaseMs ?? RELEASE_MS;
  const held = await heldRunOf(call, runId);
  // Each command exec started on it: its end kept before the computer goes, so its task and GET read it after. The gate
  // closes first, so an exec that starts from here on is refused, never answered and then lost (execStarted).
  const started = await closeGate(deps, runId);
  if (isUp(held)) await keepEnds(call, deps, runId, started);
  const first = held.labels?.[WALK.first];
  if (first !== undefined && (first === runId || (!isUp(held) && !isTerminalStatus(held.status)))) {
    const stopped = await stopAnswer(call, deps, first, runId);
    if (stopped) return stopped;
  }
  const answer = await call({ method: "POST", path: `/runs/${id(runId)}/computer/release`, body: {} });
  // 404 is a run that holds none, or one already let go: the read says which.
  if (answer.status >= 400 && answer.status !== 404) throw passed(answer);
  const deadline = Date.now() + releaseMs;
  for (;;) {
    const run = await readRun(call, runId);
    if (!run) throw notHeld(runId);
    const state = run.computer?.held?.state;
    const late = Date.now() + pollMs > deadline;
    // Released, the run ends next (a hold whose agent never started ends cancelled, the runner's adapter loop): read
    // until it has, so the answer says how it ended rather than the "queued" an unstarted run reads until then.
    if (state === "released" && (isTerminalStatus(run.status) || late)) return { status: 200, body: { id: runId, released: true, run_status: run.status, processes: await endsOf(deps, runId) } };
    if (state !== "released" && answer.status === 404) throw passed(answer);
    if (state !== "released" && late) throw new ApiError("computer_not_released", `run ${runId}'s hold reads ${state ?? "nothing"} ${releaseMs / 1000} s after its release`);
    await sleep(pollMs);
  }
}

/** DELETE of walk `first`'s first run, or of `runId`, an attempt of it still coming up: the walk stopped (its record,
 *  so no reader makes another attempt, and one making one now lets it go), then each attempt not ended let go and read
 *  until it ended (releaseMs). {id, released: true, run_status: its last attempt's}; computer_not_released when one was
 *  not seen to end. Undefined when `runId` is no attempt of that walk: it is let go as any held computer is. */
async function stopAnswer(call: Dispatch, deps: ComputersDeps, first: string, runId: string): Promise<HeldAnswer | undefined> {
  const pollMs = deps.timing?.pollMs ?? POLL_MS;
  const releaseMs = deps.timing?.releaseMs ?? RELEASE_MS;
  const before = await walkOf(call, first);
  if (!before.attempts.some((one) => one.run_id === runId)) return undefined;
  for (let had = await recordOf(deps, first); !had?.stopped; ) had = await recordSet(deps, first, had, { at: had?.at ?? 0, stopped: true });
  const walk = await walkOf(call, first);
  for (const run of walk.attempts) {
    if (isTerminalStatus(run.status)) continue;
    if (!isUp(run)) await deps.walks.putIfAbsent(START_END_PREFIX + run.run_id, { ended_by: "release" });
    const left = await letGo(call, run.run_id, pollMs, releaseMs);
    if (left !== "nothing") throw new ApiError("computer_not_released", `run ${run.run_id}, an attempt of the start ${first}, was let go and not seen to end within ${releaseMs / 1000} s: ${left}`, { details: { id: run.run_id } });
  }
  const last = await readRun(call, walk.attempts.at(-1)!.run_id);
  return { status: 200, body: { id: runId, released: true, run_status: last?.status ?? null, processes: await endsOf(deps, runId) } };
}

// ---- Volumes ----

/**
 * A named volume a computer here mounted (needs.volumes), as the store keeps it (deps.walks, under volumeKey): its
 * provider, and when a start here first asked for it. One per name: a later start that names it starts on its provider.
 * `naming`: the starts naming it on their way, their runs not made yet, each by its own token (its first run's id) to
 * when it marked it (ms; keepVolumes, cleared by that start alone once its create answered): several at once, each its
 * own. `deleting` (ms): DELETE /computers/volumes/{name} is deleting it at its provider, which no start mark may share.
 * Each mark holds for VOLUME_HOLD_MS at most, past which a server that went away mid-way holds it no longer. A row is
 * its owner's (volume-owner.ts): keyed by the owner's tag and the name, so one owner's rows are never another's, and
 * its volume at the provider is providerVolumeName's.
 */
type VolumeRow = { name: string; provider: string; created_at: string; naming?: Record<string, number>; deleting?: number };
const VOLUME_PREFIX = "computers.volume.";
/** How long a start's `naming` or a delete's `deleting` mark holds a volume: past any start's create or vendor delete. */
const VOLUME_HOLD_MS = 10 * 60_000;
/** The rows of `owner`'s volumes start with this: the tag is hex, so no name's dot runs into another owner's. */
const ownerPrefix = (owner: VolumeOwner): string => `${VOLUME_PREFIX}${ownerTag(owner)}.`;
const volumeKey = (owner: VolumeOwner, name: string): string => `${ownerPrefix(owner)}${name}`;
/** The owner of the request being served: its workspace, else the server's own (null). */
const ownerNow = (): VolumeOwner => workspaceNow() ?? null;

/** A walk can point at a later attempt. Scope the store lookup to its owner before reading any hosts: a workspace's
 * request reads its own runs alone, an unscoped (operator) request every run, and a run the store lacks reads nothing. */
async function launchNetwork(deps: ComputersDeps, id: string | undefined): Promise<NetworkPolicy> {
  if (!id || !deps.launchNetwork) return { mode: "unknown" };
  const owner = await deps.runOwner(id);
  const scope = workspaceNow();
  if (owner === undefined || (scope !== undefined && owner !== scope)) return { mode: "unknown" };
  return await deps.launchNetwork(id) ?? { mode: "unknown" };
}
const volumeRowOf = (value: unknown): VolumeRow | undefined => {
  const row = value as Json;
  if (!isObject(row) || typeof row.name !== "string" || typeof row.provider !== "string" || typeof row.created_at !== "string") return undefined;
  const naming = isObject(row.naming) ? Object.fromEntries(Object.entries(row.naming).filter((entry): entry is [string, number] => typeof entry[1] === "number")) : {};
  return { name: row.name, provider: row.provider, created_at: row.created_at, ...(Object.keys(naming).length > 0 ? { naming } : {}), ...(typeof row.deleting === "number" ? { deleting: row.deleting } : {}) };
};
/** Whether a mark of `row`'s (naming or deleting) holds now. */
const holds = (at: number | undefined, now: number): boolean => at !== undefined && now - at < VOLUME_HOLD_MS;
/** `naming`'s start marks that hold now, by token: those past VOLUME_HOLD_MS dropped. */
const liveNaming = (naming: VolumeRow["naming"], now: number): Record<string, number> => Object.fromEntries(Object.entries(naming ?? {}).filter(([, at]) => holds(at, now)));
/** `row` with `naming` as given: the field left out where it holds none. */
const withNaming = ({ naming: _, ...rest }: VolumeRow, naming: Record<string, number>): VolumeRow => (Object.keys(naming).length > 0 ? { ...rest, naming } : rest);
const beingDeleted = (name: string): ApiError => new ApiError("volume_busy", `volume ${name} is being deleted (DELETE /v2/computers/volumes/${name}): start once that finished, and the volume is made again, or name another`, { details: { name } });

/** The provider the volumes `ask` names are on, where a start here mounted any of them before; undefined for none. Two
 *  providers, or a provider named that is not theirs, is refused (422): one computer mounts one provider's volumes. */
async function volumesHome(deps: ComputersDeps, ask: StartAsk, owner: VolumeOwner): Promise<string | undefined> {
  const rows = (await Promise.all(Object.values(ask.needs.volumes ?? {}).map(async (name) => volumeRowOf(await deps.walks.get(volumeKey(owner, name)))))).filter((row): row is VolumeRow => row !== undefined);
  const homes = [...new Set(rows.map((row) => row.provider))];
  if (homes.length > 1) throw invalid([issue("needs.volumes", "not_allowed", `these volumes are on ${rows.map((row) => `${row.provider} (${row.name})`).join(", ")}: one computer mounts the volumes of one provider`)]);
  const [home] = homes;
  if (home !== undefined && ask.named !== "auto" && ask.named !== home) throw invalid([issue("provider", "not_allowed", `volume ${rows[0]!.name} is on ${home}: start this computer there, or leave provider out`)]);
  return home;
}

/** How many times a mark's compare-and-set is tried again when another start or a delete wrote the row meanwhile. */
const VOLUME_TRIES = 8;

/**
 * Each of `volumes` kept as `provider`'s and marked as named by this start on its way: its own mark (`token`, its
 * first run's id, at `at`) added to the row's `naming` beside any other start's, by a compare-and-set, marks past
 * VOLUME_HOLD_MS dropped. keepVolumes runs before the start's first create, which makes any missing, and settleVolumes
 * takes this start's mark off once that create answered, whatever else stopped it. A delete refuses (volume_busy)
 * while any start's mark holds, so no volume goes between a start's choice of it and its run. One being deleted is
 * refused (409 volume_busy), one another start kept on another provider meanwhile (422); nothing made either way.
 */
async function keepVolumes(deps: ComputersDeps, owner: VolumeOwner, volumes: Readonly<Record<string, string>>, provider: string, token: string, at: number): Promise<void> {
  for (const name of Object.values(volumes)) {
    const key = volumeKey(owner, name);
    for (let tries = 0; ; tries++) {
      const had = await deps.walks.get(key);
      const row = volumeRowOf(had);
      if (row !== undefined && holds(row.deleting, at)) throw beingDeleted(name);
      if (row !== undefined && row.provider !== provider) throw invalid([issue("needs.volumes", "not_allowed", `volume ${name} is on ${row.provider}, not ${provider}: start this computer there`)]);
      const { deleting: _, ...base } = row ?? { name, provider, created_at: deps.now().toISOString() };
      const named = withNaming(base, { ...liveNaming(row?.naming, at), [token]: at });
      const put = had === undefined ? volumeRowOf(await deps.walks.putIfAbsent(key, named))?.naming?.[token] === at : await deps.walks.replaceIf(key, had, named);
      if (put) break;
      // Another start, or a delete, wrote it meanwhile: read it again.
      if (tries >= VOLUME_TRIES) throw new ApiError("volume_busy", `volume ${name} changed under this start each time it was read: try again`, { details: { name } });
    }
  }
}

/** This start's marks (`token`) taken off `volumes`, once its create answered or anything before it stopped it: every
 *  other start's mark left as it is. Best effort: a mark not taken off lapses at VOLUME_HOLD_MS. */
async function settleVolumes(deps: ComputersDeps, owner: VolumeOwner, volumes: Readonly<Record<string, string>>, token: string): Promise<void> {
  await Promise.all(Object.values(volumes).map(async (name) => {
    const key = volumeKey(owner, name);
    for (let tries = 0; tries <= VOLUME_TRIES; tries++) {
      const had = await deps.walks.get(key);
      const row = volumeRowOf(had);
      if (row?.naming?.[token] === undefined) return;
      const { [token]: _, ...others } = row.naming;
      if (await deps.walks.replaceIf(key, had, withNaming(row, others)).catch(() => false)) return;
    }
  }));
}

/** Each volume name the computers not ended of `owner`'s mount (their run's computer.volumes, GET /runs?scope=active, each
 *  run's owner its deps.runOwner), to their ids: another owner's run that names a volume of the name mounts another. */
async function mountersOf(call: Dispatch, deps: ComputersDeps, owner: VolumeOwner): Promise<Map<string, string[]>> {
  const by = new Map<string, string[]>();
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const answer = await call({ method: "GET", path: "/runs", query: { scope: "active", limit: 100, ...(cursor ? { cursor } : {}) } });
    if (answer.status >= 400) throw passed(answer);
    const page = bodyOf(answer) as { runs?: RunRead[]; next_cursor?: string | null };
    // A run listed carries no computer field: each one not ended is read for its volumes.
    for (const listed of page.runs ?? []) {
      if (isTerminalStatus(listed.status) || seen.has(listed.run_id)) continue;
      seen.add(listed.run_id);
      // A run gone since it was listed (404) mounts nothing; any other failed read stops the caller (a delete): a check
      // that did not finish is no word that nothing mounts the volume.
      const run = await readRun(call, listed.run_id);
      if (!run || isTerminalStatus(run.status) || run.computer?.volumes === undefined) continue;
      // Its owner: undefined for a run gone since (it mounts nothing); a read that fails throws, stopping the caller.
      const its = await deps.runOwner(run.run_id);
      if (its === undefined || its !== owner) continue;
      for (const name of Object.values(run.computer?.volumes ?? {})) by.set(name, [...(by.get(name) ?? []), run.run_id]);
    }
    cursor = page.next_cursor ?? undefined;
  } while (cursor);
  return by;
}

/** GET /computers/volumes: each named volume a computer here mounted, by name: its provider, its size (null: neither
 *  Modal nor Daytona reads one back), when a start here first asked for it, and the computers not ended that mount it. */
async function volumesAnswer(call: Dispatch, deps: ComputersDeps): Promise<HeldAnswer> {
  const owner = ownerNow();
  const rows = (await deps.walks.all({ prefix: ownerPrefix(owner) })).map((row) => volumeRowOf(row.value)).filter((row): row is VolumeRow => row !== undefined);
  const mounters = await mountersOf(call, deps, owner);
  const volumes = rows.sort((a, b) => (a.name < b.name ? -1 : 1)).map((row) => ({ name: row.name, provider: row.provider, size_bytes: null, created_at: row.created_at, mounted_by: mounters.get(row.name) ?? [] }));
  return { status: 200, body: { volumes } };
}

/**
 * DELETE /computers/volumes/{name}: the volume deleted on its provider, its files with it, and dropped here. 404 for a
 * name no start here mounted; 409 volume_in_use while a computer not ended mounts it (details.ids); 409 volume_busy
 * while any start naming it is on its way (a mark of keepVolumes' that holds, whoever's) or another delete of it is.
 * Its row is marked `deleting` (compare-and-set, the start marks all lapsed) before the computers that mount it are
 * read, so a start naming it from then on is refused (keepVolumes), never recreating it after. A start that came and
 * went before the mark (the row read as it was) made a run, which that read finds. Once marked, only this delete
 * writes the row: a refusal, a read that failed or a provider delete that failed clears the mark. {name, provider,
 * deleted}: false where the provider had none of it.
 */
async function deleteVolumeAnswer(call: Dispatch, deps: ComputersDeps, name: string): Promise<HeldAnswer> {
  // The caller's own volume of the name alone: another owner's reads as none (404).
  const owner = ownerNow();
  const key = volumeKey(owner, name);
  const had = await deps.walks.get(key);
  const row = volumeRowOf(had);
  if (row === undefined) throw new ApiError("not_found", `no volume ${name} here: GET /v2/computers/volumes lists the ones computers here mounted`);
  const now = deps.now().getTime();
  if (holds(row.deleting, now)) throw beingDeleted(name);
  const busy = (): ApiError => new ApiError("volume_busy", `a start naming volume ${name} is on its way: once its computer is up, let it go, then delete`, { details: { name } });
  if (Object.keys(liveNaming(row.naming, now)).length > 0) throw busy();
  const { naming: _, ...rest } = row;
  const marked = { ...rest, deleting: now };
  // A start that named it since it was read, still on its way, changed the row: this delete is refused. One that came
  // and went meanwhile left the row as read, and its run is among the mounters read next.
  if (!(await deps.walks.replaceIf(key, had, marked))) throw busy();
  let deleted: boolean;
  try {
    const ids = (await mountersOf(call, deps, owner)).get(name) ?? [];
    if (ids.length > 0) throw new ApiError("volume_in_use", `volume ${name} is mounted by ${ids.join(", ")}: let ${ids.length === 1 ? "it" : "them"} go (DELETE /v2/computers/held/{id}) first`, { details: { ids } });
    ({ deleted } = await deps.deleteVolume(row.provider, providerVolumeName(owner, name)));
  } catch (error) {
    await deps.walks.replaceIf(key, marked, rest).catch(() => false);
    throw error;
  }
  await deps.walks.removeIf(key, marked);
  return { status: 200, body: { name, provider: row.provider, deleted } };
}

/** The operations served here, by operationId; callHeldComputer is server.ts's (after heldRunOf). */
export const HELD_OPERATIONS = ["listComputerProviders", "startHeldComputer", "listHeldComputers", "getHeldComputer", "releaseHeldComputer", "getHeldComputerExec", "listComputerVolumes", "deleteComputerVolume"] as const;

/** One of HELD_OPERATIONS, over `call` (the caller's own routes, in process): its answer, or a refusal thrown (ApiError).
 *  A route's refusal on the way is passed on as it is. */
export async function heldComputersRoute(name: (typeof HELD_OPERATIONS)[number], call: Dispatch, deps: ComputersDeps, request: { id?: string; processId?: string; query: URLSearchParams; body?: Json; key?: string; trustedLive?: boolean }): Promise<HeldAnswer> {
  try {
    switch (name) {
      case "listComputerProviders":
        return await providersAnswer(call, deps, request.query);
      case "startHeldComputer":
        return await startAnswer(call, deps, request.body ?? {}, request.key, request.trustedLive);
      case "listHeldComputers":
        return await listAnswer(call, deps, request.query);
      case "getHeldComputer":
        return await getAnswer(call, deps, request.id!);
      case "releaseHeldComputer":
        return await releaseAnswer(call, deps, request.id!);
      case "getHeldComputerExec":
        return await execEndAnswer(call, deps, request.id!, request.processId!);
      case "listComputerVolumes":
        return await volumesAnswer(call, deps);
      case "deleteComputerVolume":
        return await deleteVolumeAnswer(call, deps, request.id!);
    }
  } catch (error) {
    if (error instanceof Passed) return error.answer;
    throw error;
  }
}
