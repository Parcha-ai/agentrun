// Load shedding: a server that falls behind refuses reads before it starts them, so a run's start, message, stop or cancel
// and the health and liveness checks still answer while a client polls more than the server can serve. A refused read is
// 503 `unavailable`, retryable, with `retry_after_ms` and a Retry-After header, and nothing of it was read or built.
//
// Only a read is refused: a GET or HEAD, once its credential was checked (server.ts routeOf). Every other method, and the
// answers given before the credential check (GET /v2/live, /v2/health, /v2/capabilities), are never refused here. A read
// is refused when
//   - the event loop is behind: over the last 5 s, the 99th percentile of how late its watch's ticks came (liveness.ts
//     LoopWatch, the measure GET /v2/live answers from) is LAG_MS or more, and the loop was held for HELD_PCT of that
//     time or more by holds other than its longest, so one stall is not a loop behind however long it was (once it is
//     over the loop is free, and the reads that waited on it are answered) but holds one after another are. A loop that falls behind again soon after reads
//     were let back in keeps them refused for longer each time (a cool-off from COOL_MS, doubling up to COOL_MAX_MS), so
//     reads that hold the loop are not let in again every 5 s;
//   - READS reads are in flight on the server; or
//   - its caller has as many in flight as its lane takes. A lane is the caller a read is for: a workspace (the
//     AgentRun-Workspace a server token sent), a person (the AgentRun-Caller a server token sent), an API key made in the
//     console, each CALLER_READS; a server token sent for no one (the host's own reads, the console's session), HOST_READS;
//     and a server token's list of working runs in the light view (`view=light`, a host's sweep of the runs under way),
//     SWEEP_READS, which no other caller's reads count against and which the loop's lag and READS never refuse: it reads
//     rows alone, and refusing it would send the host to read each run on its own.
// A read is in flight from its start until its answer is over (its response closes; a read called in process, an MCP
// tool's, closes its response whether it answered or threw). The timeline's event stream and long poll (`wait_ms`) wait
// most of that time, so they are not counted (WAITING_READS): the loop's lag still refuses them before they start.
//
// AGENTRUN_SHED=0 turns it off. Each bound is a variable: a number of 1 or more, else its default.
import { createHmac, randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import { logLine } from "./print.js";

export const SHED_ENV = "AGENTRUN_SHED";
export const SHED_LAG_ENV = "AGENTRUN_SHED_LAG_MS";
export const SHED_READS_ENV = "AGENTRUN_SHED_READS";
export const SHED_CALLER_READS_ENV = "AGENTRUN_SHED_CALLER_READS";
export const SHED_HOST_READS_ENV = "AGENTRUN_SHED_HOST_READS";
export const SHED_SWEEP_READS_ENV = "AGENTRUN_SHED_SWEEP_READS";
export const SHED_HELD_PCT_ENV = "AGENTRUN_SHED_HELD_PCT";

/** The bounds, each a whole number of 1 or more. */
export interface ShedSettings {
  /** The loop's lag (its 99th percentile over the watch's window, ms) at which reads are refused. */
  readonly lagMs: number;
  /** The share of the watch's window (percent, 1 to 100) the loop must have been held for as well. */
  readonly heldPct: number;
  /** Reads in flight on the server at which another is refused. */
  readonly reads: number;
  /** Reads in flight for one workspace, person or API key. */
  readonly callerReads: number;
  /** Reads in flight for a server token sent for no one, or the console's session. */
  readonly hostReads: number;
  /** A server token's light lists of working runs in flight. */
  readonly sweepReads: number;
}

/** The reads answered before a request's credential is checked, which shedding never refuses: the liveness, health and
 *  capabilities checks, the document, the owner's session, a computer's daemon, the sign-in callbacks, and an SDK or CLI
 *  learning run's own read under its own credential. The served document marks every other read's 503 (openapi.ts). */
export const NEVER_SHED: ReadonlySet<string> = new Set(["getLive", "getHealth", "getCapabilities", "getOpenapi", "getAuthSession", "getComputerDaemon", "mcpOAuthCallback", "mcpOAuthClient", "gitHubCallback", "gitHubInstalled", "getSdkRun", "getCliLearningRun"]);

/** The reads that may wait for what they read (an event stream, a long poll's `wait_ms`): not counted in flight then. */
export const WAITING_READS: ReadonlySet<string> = new Set(["getTimeline"]);

export const DEFAULT_SHED: ShedSettings = { lagMs: 500, heldPct: 50, reads: 64, callerReads: 4, hostReads: 32, sweepReads: 2 };

/** The first cool-off after a lag that came back soon after the last (ms), and the longest. */
export const COOL_MS = 5_000;
export const COOL_MAX_MS = 30_000;
/** How soon after reads were let back in a lag counts as coming back (ms), past the cool-off then. */
export const RECUR_MS = 10_000;
/** The wait a refused read is told for a full server or caller (ms). */
export const BUSY_RETRY_MS = 1_000;

/** The settings from the environment; undefined when AGENTRUN_SHED is "0" (off). */
export function shedSettingsOf(env: NodeJS.ProcessEnv): ShedSettings | undefined {
  if (env[SHED_ENV]?.trim() === "0") return undefined;
  const bound = (name: string, fallback: number) => {
    const given = env[name]?.trim();
    const value = given ? Number(given) : Number.NaN;
    return Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
  };
  return {
    lagMs: bound(SHED_LAG_ENV, DEFAULT_SHED.lagMs),
    heldPct: Math.min(100, bound(SHED_HELD_PCT_ENV, DEFAULT_SHED.heldPct)),
    reads: bound(SHED_READS_ENV, DEFAULT_SHED.reads),
    callerReads: bound(SHED_CALLER_READS_ENV, DEFAULT_SHED.callerReads),
    hostReads: bound(SHED_HOST_READS_ENV, DEFAULT_SHED.hostReads),
    sweepReads: bound(SHED_SWEEP_READS_ENV, DEFAULT_SHED.sweepReads),
  };
}

/** Why a read was refused: the loop is behind, the server has its reads in flight, or the read's caller has. */
export type ShedReason = "loop_behind" | "server_busy" | "caller_busy";
export const SHED_REASONS: readonly ShedReason[] = ["loop_behind", "server_busy", "caller_busy"];

/** Whose a read is: `caller` (a workspace, a person, an API key), `host` (a server token for no one, the console's
 *  session) or `sweep` (a server token's light list of working runs). `key` names the one caller. */
export interface ShedLane {
  readonly kind: "caller" | "host" | "sweep";
  readonly key: string;
  /** What the lane is for, as a refusal's line names it: a workspace, a person or an API key (`caller`, CALLER_READS
   *  each); `host`, a server token's reads sent for no one, or `session`, the console's (`host`, HOST_READS each); a
   *  server token's sweep (`sweep`). Its kind when not given. */
  readonly source?: "workspace" | "person" | "key" | "host" | "session" | "sweep";
}

/** A read refused, as `onRefuse` is told it: why, whose lane, the lane's bound and its reads in flight, and the server's.
 *  The lane's key is in `lane` for the caller to group by; a log line names it only by a digest (shedRefusalLog). */
export interface ShedRefusal {
  readonly reason: ShedReason;
  readonly lane: ShedLane;
  readonly laneCap: number;
  readonly laneInFlight: number;
  readonly reads: number;
  readonly readsCap: number;
}

/** A read let in, to `release` once its answer is over (once: a second call does nothing); or refused, with why and how
 *  long its caller should wait. */
export type ShedVerdict = { readonly release: () => void } | { readonly refused: ShedReason; readonly retryAfterMs: number };

/** The loop as shedding reads it: its lag (LoopWatch.lagMs), how long it was held in the window (LoopWatch.busyMs), and
 *  how much of that was its longest single hold (LoopWatch.longestMs; 0 when not given). */
export interface LoopNow {
  readonly lagMs: number;
  readonly busyMs: number;
  readonly longestMs?: number;
}

/** The shedding of one server. `loop()`: the loop now. `now` (ms, monotonic) is a test's to set; `windowMs` is the watch's. */
export class LoadShed {
  readonly settings: ShedSettings;
  readonly #loop: () => LoopNow;
  readonly #now: () => number;
  readonly #windowMs: number;
  readonly #onRefuse: ((refusal: ShedRefusal) => void) | undefined;
  /** Reads in flight by lane key, and on the server (the sweep's are only in its lane). */
  readonly #lanes = new Map<string, number>();
  #reads = 0;
  /** Reads refused since the start, by why. */
  readonly #refused: Record<ShedReason, number> = { loop_behind: 0, server_busy: 0, caller_busy: 0 };
  /** The loop's lag: whether reads are refused for it, when it was first seen gone (undefined while it is not), when
   *  reads were last let back in, and the cool-off of this lag. */
  #behind = false;
  #calmFrom: number | undefined;
  #letIn = Number.NEGATIVE_INFINITY;
  #coolMs = 0;

  /** `onRefuse`: told each read refused, with whose lane it was (a log line, shedRefusalLog). What it throws is dropped:
   *  the refusal stands either way. */
  constructor(settings: ShedSettings, loop: () => LoopNow, { now = () => performance.now(), windowMs = 5_000, onRefuse }: { now?: () => number; windowMs?: number; onRefuse?: (refusal: ShedRefusal) => void } = {}) {
    this.settings = settings;
    this.#loop = loop;
    this.#now = now;
    this.#windowMs = windowMs;
    this.#onRefuse = onRefuse;
  }

  /** A read for `lane`, let in or refused. `counted`: false for a read that waits most of its time (a stream, a long poll),
   *  which only the loop's lag refuses and which is never in flight here. */
  admit(lane: ShedLane, counted = true): ShedVerdict {
    const cap = lane.kind === "sweep" ? this.settings.sweepReads : lane.kind === "host" ? this.settings.hostReads : this.settings.callerReads;
    const key = `${lane.kind} ${lane.key}`;
    const inLane = this.#lanes.get(key) ?? 0;
    const refuse = (reason: ShedReason, waitMs: number): ShedVerdict => {
      try {
        this.#onRefuse?.({ reason, lane, laneCap: cap, laneInFlight: inLane, reads: this.#reads, readsCap: this.settings.reads });
      } catch {
        // Whoever is told (an embedder's log sink) never decides the answer: a teller that throws leaves the read refused.
      }
      return this.#refuse(reason, waitMs);
    };
    if (lane.kind !== "sweep" && this.#loopBehind()) return refuse("loop_behind", this.#coolMs + this.#windowMs);
    if (!counted) return { release: () => undefined };
    if (lane.kind !== "sweep" && this.#reads >= this.settings.reads) return refuse("server_busy", BUSY_RETRY_MS);
    if (inLane >= cap) return refuse("caller_busy", BUSY_RETRY_MS);
    this.#lanes.set(key, inLane + 1);
    const server = lane.kind !== "sweep";
    if (server) this.#reads++;
    let open = true;
    return {
      release: () => {
        if (!open) return;
        open = false;
        const left = (this.#lanes.get(key) ?? 1) - 1;
        if (left > 0) this.#lanes.set(key, left);
        else this.#lanes.delete(key);
        if (server) this.#reads--;
      },
    };
  }

  /** Reads in flight on the server (the sweep's not among them). */
  inFlight(): number {
    return this.#reads;
  }

  /** Reads refused since the start, by why. */
  refused(): Readonly<Record<ShedReason, number>> {
    return { ...this.#refused };
  }

  #refuse(reason: ShedReason, waitMs: number): ShedVerdict {
    this.#refused[reason]++;
    return { refused: reason, retryAfterMs: Math.max(BUSY_RETRY_MS, Math.ceil(waitMs / 1000) * 1000) };
  }

  /** Whether reads are refused for the loop's lag now. While the lag is LAG_MS or more and the loop was held for HELD_PCT
   *  of the window by holds other than its longest they are; once it is under, only
   *  for this lag's cool-off from when a read first found it gone. A lag that comes back within RECUR_MS and the last cool-off of
   *  reads being let back in doubles the cool-off (COOL_MS at least, COOL_MAX_MS at most); one that comes later has none. */
  #loopBehind(): boolean {
    const now = this.#now();
    const loop = this.#loop();
    const heldMs = loop.busyMs - (loop.longestMs ?? 0);
    if (loop.lagMs >= this.settings.lagMs && heldMs * 100 >= this.#windowMs * this.settings.heldPct) {
      if (!this.#behind) {
        this.#behind = true;
        this.#coolMs = now - this.#letIn <= RECUR_MS + this.#coolMs ? Math.min(COOL_MAX_MS, Math.max(COOL_MS, this.#coolMs * 2)) : 0;
      }
      this.#calmFrom = undefined;
      return true;
    }
    if (!this.#behind) return false;
    this.#calmFrom ??= now;
    if (now - this.#calmFrom < this.#coolMs) return true;
    this.#behind = false;
    this.#letIn = now;
    return false;
  }
}

/** How often one lane's refusals are said in a line at most (ms): a lane refused again sooner is counted, and its next
 *  line says how many. */
export const REFUSAL_LINE_EVERY_MS = 5_000;
/** The most refusal lines said in REFUSAL_LINE_EVERY_MS, whatever the lanes: past it, a lane's refusals wait for its next
 *  line, and once the window is over one `read_shed_suppressed` line says how many lines were held back. */
export const REFUSAL_LINES_AT_MOST = 50;
/** The most lanes whose last line is remembered: past it, those last told longest ago are forgotten first. */
const REFUSAL_LANES_KEPT = 1_024;

/** The log lines of a read refused: a `read_shed` line, or none when its lane had one within REFUSAL_LINE_EVERY_MS or
 *  REFUSAL_LINES_AT_MOST were said in the window. It says why, the lane's source (workspace, person, key, host, session
 *  or sweep), a digest of the lane (8 hex of an HMAC under `salt`, random per server, so one lane's lines group together
 *  and no line names a workspace, person, key or token, nor the same lane across restarts), the lane's bound and reads
 *  in flight, the server's, and the reads refused in the lane since its last line, this one included. The first line of a
 *  window after one that held lines back is preceded by `read_shed_suppressed` with how many. */
export function shedRefusalLog({ now = () => performance.now(), salt = randomBytes(16) }: { now?: () => number; salt?: Buffer } = {}): (refusal: ShedRefusal) => string[] {
  // The lanes told in a line, by when and their refusals since. At most REFUSAL_LINES_AT_MOST join it a window, so one
  // told within REFUSAL_LINE_EVERY_MS is never among those forgotten. Apart from it, the refusals of lanes the global
  // bound held back, never told: past REFUSAL_LANES_KEPT of those, the oldest's count is dropped, never a told lane's.
  const told = new Map<string, { at: number; refused: number }>();
  const held = new Map<string, number>();
  const bounded = <V>(lanes: Map<string, V>, id: string, value: V) => {
    lanes.delete(id);
    lanes.set(id, value);
    if (lanes.size > REFUSAL_LANES_KEPT) lanes.delete(lanes.keys().next().value as string);
  };
  let windowFrom = Number.NEGATIVE_INFINITY;
  let said = 0;
  let suppressed = 0;
  return ({ reason, lane, laneCap, laneInFlight, reads, readsCap }) => {
    const id = createHmac("sha256", salt).update(`${lane.kind} ${lane.key}`).digest("hex").slice(0, 8);
    const at = now();
    const last = told.get(id);
    if (last && at - last.at < REFUSAL_LINE_EVERY_MS) {
      last.refused++;
      return [];
    }
    const lines: string[] = [];
    if (at - windowFrom >= REFUSAL_LINE_EVERY_MS) {
      if (suppressed) lines.push(logLine("read_shed_suppressed", { suppressed, level: "warn" }));
      windowFrom = at;
      said = 0;
      suppressed = 0;
    }
    if (said >= REFUSAL_LINES_AT_MOST) {
      // Its refusals wait for its next line.
      suppressed++;
      bounded(held, id, (held.get(id) ?? 0) + 1);
      return lines;
    }
    said++;
    const refused = (last?.refused ?? 0) + (held.get(id) ?? 0) + 1;
    held.delete(id);
    bounded(told, id, { at, refused: 0 });
    lines.push(logLine("read_shed", { reason, lane: lane.source ?? lane.kind, lane_id: id, lane_cap: laneCap, lane_in_flight: laneInFlight, reads_in_flight: reads, reads_cap: readsCap, refused, level: "warn" }));
    return lines;
  };
}
