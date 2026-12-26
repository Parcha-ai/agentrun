// Run-scoped media calls. Script values always come from the journal. Network IO takes place
// after the VM has closed, with the same run key the fal tool uses.
import { createHash } from "node:crypto";
import type { JsonValue } from "@parcha/agentrun-kernel";
import { FAL_REQUESTS_PATH, type FalJobDeps } from "../fal-gateway.js";
import { falModelIdIssue } from "../fal-gateway-models.js";
import { FAL_LENGTH_RULES } from "../fal-length-rule.js";
import { falHidden } from "../fal-price.js";
import type { PaidBooking } from "../paid-calls.js";
import { SAVE_MAX_BYTES } from "../web-save.js";
import { mediaAssets, type MediaPin, type MediaResolver, OutputUnread } from "./media-assets.js";
import { driveMediaJob, MEDIA_UNPRICED_MARKS, type MediaJobState, type MediaReceipt } from "./media-job.js";
import { MediaProblem } from "./media-failure.js";
import { runMediaProgram, type MediaCall, type MediaProgram, type MediaRecord, type MediaStep } from "./media-program.js";

export type MediaEntry =
  | { type: "start"; until: number; fingerprint: string }
  // `allowance`: the program's whole script time when the entry was written, absent before it was recorded (BASE_SCRIPT_MS).
  | { type: "script"; remaining: number; allowance?: number }
  | { type: "overrun" }
  | { type: "pins"; pins: MediaPin[] }
  | { type: "save"; index: number; digest: string; path: string; ref: string }
  | { type: "cancel"; cancel: boolean }
  | { type: "requested"; step: string }
  | { type: "job"; job: MediaJobState; failedCall?: string }
  | { type: "delivery"; output: JsonValue; failedCall?: string; rejected?: string[] }
  | { type: "answer"; record: MediaRecord; receipt?: MediaReceipt };

export interface MediaHost {
  runId: string;
  signal: AbortSignal;
  gateway: FalJobDeps;
  tools?: import("../media-tools.js").MediaTools;
  paid: PaidBooking;
  capUsd?: number;
  cancelled(): boolean;
  recovered?: MediaReceipt;
  overrun(): Promise<boolean>;
  allow(call: MediaCall): Promise<void>;
  persist(entry: MediaEntry): Promise<void>;
}

type Catalog = { models: Array<Record<string, JsonValue>>; loading: boolean; next_cursor?: string; note?: string };
const INPUT_BYTES = 50 * 1024 * 1024;
/** One program's whole script time, across every pass and claim. Each call replays the program once, so this follows
 *  MEDIA_MAX_CALLS: about 2.8 s a call. */
const SCRIPT_MS = 180_000;
/** The allowance of a program whose history names none. It gets the difference when it resumes, so its later calls
 *  have the same time as a new program's. */
const BASE_SCRIPT_MS = 90_000;

// A media service failure that says whether the same call may go through in a moment (a 5xx, a timeout or rate limit
// answer, a page with no body) or fails the same way again (no key or no gateway route, a 401/403 or other refusal, an
// answer larger than the call takes). The message is the same either way: no service text crosses into it. A non-OK
// answer keeps its status, so a catalog read can tell a query it rejected (400/422) from a refusal of the run, and a file
// read a file that can't be had from a service that failed; an answer larger than the call takes is a 413.
class BrokerFault extends Error {
  constructor(message: string, readonly transient: boolean, readonly status?: number) {
    super(message);
  }
}
const TRANSIENT_STATUS = (status: number) => status >= 500 || status === 408 || status === 429;

async function broker(host: MediaHost, path: string, limit: number, body?: unknown) {
  const { gateway, signal } = host;
  const key = gateway.key?.();
  if (!key || !gateway.base || gateway.route !== "gateway") throw new BrokerFault("Media needs a run key.", false);
  const response = await (gateway.fetch ?? fetch)(gateway.base + path, {
    method: body === undefined ? "GET" : "POST", redirect: "error",
    headers: { authorization: `Bearer ${key}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
  });
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > limit) {
    void response.body?.cancel().catch(() => {});
    const transient = response.ok ? !response.body : TRANSIENT_STATUS(response.status);
    throw new BrokerFault("The media service could not read this model or file.", transient,
      response.ok ? (response.body ? 413 : undefined) : response.status);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw new BrokerFault("Media input too large.", false, 413);
    chunks.push(chunk);
  }
  const mime = response.headers.get("content-type")?.split(";")[0]?.trim() || "application/octet-stream";
  return { bytes: Buffer.concat(chunks, size), mime };
}

async function catalog(host: MediaHost, args: Record<string, string>): Promise<Catalog> {
  const query = new URLSearchParams(args);
  const { bytes } = await broker(host, "/fal-models?" + query.toString(), 256 * 1024);
  const page: Catalog = JSON.parse(bytes.toString("utf8"));
  if (!Array.isArray(page.models)) throw new Error("Unreadable media catalog.");
  const models = page.models.flatMap((row) => {
    if (typeof row.id !== "string" || falModelIdIssue(row.id) || falHidden(row.id)) return [];
    if (!host.gateway.find && !host.gateway.models?.includes(row.id)) return [];
    const shown = Object.fromEntries(Object.entries(row).filter(([k]) => [
      "id", "name", "category", "description", "retires_at", "replacement", "input_schema", "output_schema", "note",
    ].includes(k)));
    return [shown];
  });
  return { models, loading: page.loading === true, ...(page.next_cursor ? { next_cursor: page.next_cursor } : {}),
    ...(typeof page.note === "string" ? { note: page.note } : {}) };
}

/** Whether the catalog's row for a model says fal retired it by now. */
const retired = (host: MediaHost, row: Record<string, JsonValue>) =>
  typeof row.retires_at === "string" && Date.parse(row.retires_at) <= (host.gateway.now ?? Date.now)();

// A catalog read the program or a run depends on. Either way it fails, it ends the run before anything is held or sent.
// A catalog that does not answer for now (no connection or a timeout, a 5xx or rate limit answer, an unreadable page)
// ends it as catalog_unavailable, retryable: the same call may go through once it answers. One that refuses the call (no
// key or gateway route for the run, a 401/403 or other refusal, a page larger than a call takes) ends it as
// catalog_refused: the same call fails the same way again. One that rejects the query itself (a 400/422: a paging cursor
// it no longer takes, a search field or id it does not accept) ends it as catalog_query: the program's arguments, not the
// run's access, so the same call fails again until the program changes them.
async function answered(host: MediaHost, args: Record<string, string>): Promise<Catalog> {
  try {
    return await catalog(host, args);
  } catch (error) {
    host.signal.throwIfAborted();
    // Anything but a broker refusal is the connection or the page: fetch's network error or timeout, an unparsable page.
    const fault = error instanceof BrokerFault ? error : undefined;
    if (fault?.status === 400 || fault?.status === 422) throw new MediaProblem({ kind: "catalog_query" });
    throw new MediaProblem({ kind: (fault?.transient ?? true) ? "catalog_unavailable" : "catalog_refused" });
  }
}

// A model the caller named that the catalog, as this agent may read it, has not (or has retired) is the caller's input.
// A catalog still loading may yet hold it: that is no answer about the model, so the call ends as catalog_loading.
async function exact(host: MediaHost, id: string): Promise<Record<string, JsonValue>> {
  if (falModelIdIssue(id) || falHidden(id)) throw new MediaProblem({ kind: "model_unknown" });
  const page = await answered(host, { id });
  const match = page.models.find((row) => row.id === id);
  if (!match && page.loading) throw new MediaProblem({ kind: "catalog_loading" });
  if (!match || retired(host, match)) throw new MediaProblem({ kind: "model_unknown" });
  return match;
}

// The input schema a run of a named model is staged by: its catalog row's. A catalog answer with no row for the model
// (none, a catalog still loading, or one a stale listing left out) says nothing about whether fal serves it, so the model
// is sent all the same and priced as any job is (falJob's order). It is staged by the input schema fal's OpenAPI states
// for it, else by none. Only a row that says fal retired it ends the run here; past that, fal's own answer to the submit
// does (model_unserved). A catalog that does not answer at all ends the run before any hold, as catalog_unavailable: no
// hold may sit on a job whose gateway is failing.
async function runSchema(host: MediaHost, id: string): Promise<unknown> {
  if (falModelIdIssue(id) || falHidden(id)) throw new MediaProblem({ kind: "model_unknown" });
  const page = await answered(host, { id });
  const match = page.models.find((row) => row.id === id);
  if (match && retired(host, match)) throw new MediaProblem({ kind: "model_unknown" });
  if (match?.input_schema !== undefined) return match.input_schema;
  const read = await (host.gateway.lengths ?? FAL_LENGTH_RULES).schemaFor?.(id, host.signal);
  host.signal.throwIfAborted();
  return read && "schema" in read ? read.schema : undefined;
}

// A cancel acknowledgement for active work is not a refund. Continue reading its receipt
// through the normal result path. A lost cancel reply must not turn into another submit.
async function cancelAccepted(host: MediaHost, receipt: MediaReceipt) {
  const { gateway, signal } = host;
  const key = gateway.key?.();
  if (gateway.route !== "gateway" || !gateway.base || !key) throw new Error("Media needs a gateway.");
  const app = receipt.app ?? receipt.model.split("/").slice(0, 2).join("/");
  const path = `${FAL_REQUESTS_PATH}/${app}/requests/${receipt.request_id}/cancel`;
  const response = await (gateway.fetch ?? fetch)(gateway.base + path, {
    method: "PUT", redirect: "error", headers: { authorization: `Bearer ${key}` },
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  }).catch(() => undefined);
  void response?.body?.cancel().catch(() => {});
  signal.throwIfAborted();
  if (response?.status === 200) throw new Error("Media queue cancellation confirmed.");
  if (response?.ok) await host.persist({ type: "requested", step: receipt.step });
}

const UNSAVED_SHOWN = 4;
const UNSAVED_WORDS = 200;
/** Why outputs went unsaved, as the host's own words (fal-gateway.ts unsaved: refused or error), each with any URL taken
 *  out and at most UNSAVED_WORDS characters, the first UNSAVED_SHOWN alone: for the run's journal and its runner's log. */
export function unsavedReasons(unsaved: readonly { refused?: string; error?: string }[]): string[] {
  return unsaved.slice(0, UNSAVED_SHOWN).map((one) => {
    // A refusal's own words may start "refused: " already: said once.
    const words = (one.refused?.replace(/^refused: /, "") ?? one.error ?? "not saved").replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>");
    return `${one.refused !== undefined ? "refused" : "error"}: ${words.length > UNSAVED_WORDS ? `${words.slice(0, UNSAVED_WORDS - 1)}…` : words}`;
  });
}

const SAVE_MAX_MIB = SAVE_MAX_BYTES / (1024 * 1024);
/** The words an output past the most a file may be is refused in (pi-browser public-fetch.ts publicDownload). */
const OVER_MAX = `refused: the file is over ${SAVE_MAX_MIB} MiB`;

export type MediaOutcome = { state: "parked"; wakeAt: number } | { state: "ended"; output: JsonValue };

export async function mediaEffects(program: MediaProgram, host: MediaHost, history: readonly MediaEntry[]): Promise<MediaOutcome> {
  const now = host.gateway.now ?? Date.now;
  const start = history[0];
  if (start && start.type !== "start") throw new Error("Invalid media history.");
  const until = start?.until ?? now() + 24 * 60 * 60_000;
  const fingerprint = createHash("sha256").update(JSON.stringify([program.language ?? "javascript", program.code])).digest("hex");
  if (start && start.fingerprint !== fingerprint) throw new Error("Media program diverged.");
  if (!start) await host.persist({ type: "start", until, fingerprint });
  const spent = history.filter((entry) => entry.type === "script");
  const allowed = spent.findLast((entry) => entry.allowance !== undefined)?.allowance ?? (spent.length ? BASE_SCRIPT_MS : SCRIPT_MS);
  let remaining = (spent.at(-1)?.remaining ?? SCRIPT_MS) + Math.max(0, SCRIPT_MS - allowed);
  // Debit a whole pass before entering the VM. A lost claim cannot reset the allowance.
  // On a clean exit return the unused part. Network and queue time use the outer deadline.
  async function execute(): Promise<MediaStep> {
    const spentUp = () => new MediaProblem({ kind: "time_limit", seconds: SCRIPT_MS / 1000, finished: records.length });
    if (remaining < 1) throw spentUp();
    const budget = Math.min(10_000, remaining, until - now());
    if (budget < 1) throw new Error("Media program expired.");
    await host.persist({ type: "script", remaining: remaining - budget, allowance: SCRIPT_MS });
    const before = performance.now();
    const used = () => Math.max(1, Math.ceil(performance.now() - before));
    const next = await runMediaProgram(program, records, host.signal, budget).catch((error: unknown) => {
      // Stopped by the last of the program's script time: told as that, never as a failed script or runner.
      const named = error instanceof MediaProblem && error.reason.kind !== "jail";
      throw !named && !host.signal.aborted && budget === remaining && used() >= budget ? spentUp() : error;
    });
    remaining -= used();
    if (remaining < 0) throw spentUp();
    if (now() >= until) throw new Error("Media program expired.");
    await host.persist({ type: "script", remaining, allowance: SCRIPT_MS });
    return next;
  }
  const records: MediaRecord[] = [];
  let pins: MediaPin[] = [];
  let prior: MediaJobState | undefined;
  let saving: Extract<MediaEntry, { type: "save" }> | undefined;
  let requested: string | undefined;
  let current: MediaCall | undefined;
  let exceeded = history.some((entry) => entry.type === "overrun");
  // The run's answered jobs whose unpriced hold their completed result freed (unpricedSubmit): at most
  // MEDIA_UNPRICED_MARKS a run, so the cap still bounds the rest.
  let marked = history.filter((entry) => entry.type === "answer" && entry.receipt?.unpricedSubmit === true).length;
  const checkCap = async () => {
    if (!exceeded && await host.overrun()) {
      exceeded = true;
      await host.persist({ type: "overrun" });
    }
  };
  await checkCap();
  for (const entry of history) {
    if (entry.type === "pins") pins = entry.pins;
    if (entry.type === "save") saving = entry;
    if (entry.type === "requested") requested = entry.step;
    if (entry.type === "job") {
      if (entry.job.index !== records.length + 1) throw new Error("Invalid media job order.");
      prior = entry.job;
    }
    if (entry.type === "answer") {
      if (entry.record.index !== records.length + 1 || (entry.record.kind === "run" && (!entry.receipt || !prior ||
          !("request_id" in prior) || entry.receipt.request_id !== prior.request_id || entry.record.digest !== prior.digest))) {
        throw new Error("Invalid media answer order.");
      }
      records.push(entry.record);
      saving = undefined;
      prior = undefined;
    }
  }
  const resolve: MediaResolver = async (source, maxBytes) => {
    if ("disk_path" in source) throw new MediaProblem({ kind: "disk_path" });
    try {
      return await broker(host, "/grep/fal/upload", Math.min(INPUT_BYTES, maxBytes), { source });
    } catch (error) {
      // The service's answer about the file itself: too large, not there or not a reference. Its 403 can also refuse the
      // run itself (its key, its access), so that one is never told as the file's fault.
      const status = error instanceof BrokerFault ? error.status : undefined;
      if (status === 413) throw new MediaProblem({ kind: "input_file", why: "too_large" });
      if (status === 404 || status === 422) throw new MediaProblem({ kind: "input_file", why: "unreadable" });
      throw error;
    }
  };
  const assets = mediaAssets({
    ...host.gateway, runId: host.runId, signal: host.signal, pins, resolve,
    ...(saving ? { recoveringSave: saving } : {}),
    beforeSave: async (intent) => {
      if (current?.kind !== "save") throw new Error("Unexpected media save.");
      await host.persist({ type: "save", index: current.index, digest: current.digest, ...intent });
    },
    checkpoint: async (saved) => host.persist({ type: "pins", pins: saved }),
  });
  for (;;) {
    host.signal.throwIfAborted();
    if (!prior && host.cancelled()) throw new Error("Media program stopped.");
    if (!prior && exceeded) throw new Error("Media cap exceeded.");
    // A poll uses only the recorded identity. It cannot dispatch or stage input.
    // The next pass checks the whole prefix including this call before any new effect.
    const next: MediaStep = prior ? { status: "pending", call: {
      index: prior.index, kind: "run", digest: prior.digest, args: { model: prior.model, input: {} },
    } } : await execute();
    if (now() >= until) throw new Error("Media program expired.");
    if (next.status === "complete") return { state: "ended", output: next.value };
    const { call } = next;
    const { kind, index, digest } = call;
    current = call;
    if (saving && (kind !== "save" || index !== saving.index || digest !== saving.digest)) throw new Error("Media save diverged.");
    if (now() >= until) throw new Error("Media program expired.");
    const admit = async () => {
      await host.allow(call);
      host.signal.throwIfAborted();
      if (host.cancelled() || now() >= until) throw new Error("Media program stopped.");
    };
    if (!prior) await admit();
    host.signal.throwIfAborted();
    let result: JsonValue;
    let receipt: MediaReceipt | undefined;
    switch (call.kind) {
      case "list":
      case "search":
        result = "id" in call.args ? await exact(host, call.args.id) : await answered(host, call.args);
        break;
      case "upload":
        result = await assets.upload(call.args);
        break;
      case "save":
        result = await assets.save(call.args);
        break;
      case "run": {
        const { model, input } = call.args;
        if (prior && "request_id" in prior && prior.step !== requested && host.cancelled()) {
          await cancelAccepted(host, prior);
        }
        const job = await driveMediaJob({
          ...(host.capUsd !== undefined ? { capUsd: host.capUsd } : {}),
          unpricedMarksLeft: Math.max(0, MEDIA_UNPRICED_MARKS - marked),
          runId: host.runId, index, digest, model, signal: host.signal, gateway: host.gateway, ...(host.tools ? { tools: host.tools } : {}),
          paid: { ...host.paid, admit: async (...args) => { await admit(); return host.paid.admit(...args); },
            settle: (...args) => host.paid.settle(...args) }, ...(prior ? { prior } : {}),
          persist: (job) => host.persist({ type: "job", job, ...(host.tools?.rejectedCall ? { failedCall: host.tools.rejectedCall } : {}) }),
          input: async () => {
            // Only a proven unused decision can need fresh input on replay. Polls
            // never rerun the program, and the placeholder input must never leave.
            let original = input;
            if (prior) {
              if (host.cancelled()) throw new Error("Media program stopped.");
              const replay = await execute();
              if (replay.status !== "pending" || replay.call.kind !== "run" || replay.call.index !== index ||
                  replay.call.digest !== digest || replay.call.args.model !== model) throw new Error("Media replay diverged.");
              original = replay.call.args.input;
              await admit();
            }
            const staged = await assets.stage(original, await runSchema(host, model));
            await admit();
            return staged;
          },
        });
        if (!prior || job.state === "complete") await checkCap();
        if (job.state === "parked") return job;
        // Collection and its final meter refresh are complete. Do not let
        // the program advance to another paid effect after a rejected receipt.
        if (host.tools?.rejectedCall) throw new Error("Media receipt rejected.");
        receipt = job.receipt;
        let unsaved = job.answer.unsaved;
        let unread = false;
        if (!unsaved?.length) {
          try {
            result = await assets.collect(job.answer);
            break;
          } catch (error) {
            // The output is in the run's files and only its read-back failed: collected again as a failed save is, from
            // the same job and the file kept there (fal-gateway.ts), so nothing is made or paid for twice.
            if (!(error instanceof OutputUnread)) throw error;
            unread = true;
            unsaved = [{ url: "", error: `not read back: ${error.message}` }];
          }
        }
        // Each collection's reasons journaled with the job and said on the runner's log, so its run's history says why no
        // file landed. An output refused (bytes of no type the run's files take, a type fal names that none holds) is
        // refused the same on every collection: the run ends here. One whose download or write failed is collected
        // again, at most three times, counted apart from its failed result reads (media-job.ts failures). Either end is
        // the program's typed failure, never an unexpected error.
        const reasons = unsavedReasons(unsaved);
        if (prior && "request_id" in prior) {
          const saveFailures = (prior.saveFailures ?? 0) + 1;
          if (!unsaved.some((one) => one.refused !== undefined) && saveFailures <= 3) {
            const wakeAt = now() + 10_000;
            await host.persist({ type: "job", job: { ...prior, wakeAt, saveFailures, unsaved: reasons } });
            host.gateway.log?.(`media run ${host.runId} job ${index} collected again later (${saveFailures} of 3): unsaved=${JSON.stringify(reasons)}`);
            return { state: "parked", wakeAt };
          }
          await host.persist({ type: "job", job: { ...prior, saveFailures, unsaved: reasons } });
        }
        throw new MediaProblem({ kind: "output_unsaved", ...(unread ? { unread } : {}),
          ...(unsaved.some((one) => one.refused === OVER_MAX) ? { overMib: SAVE_MAX_MIB } : {}) }, reasons);
      }
    }
    const record = { index, kind, digest, result };
    await host.persist({ type: "answer", record, ...(receipt ? { receipt } : {}) });
    if (receipt?.unpricedSubmit === true) marked += 1;
    records.push(record);
    saving = undefined;
    prior = undefined;
  }
}
