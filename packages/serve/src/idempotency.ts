import { createHash, randomUUID } from "node:crypto";
import { rename, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { AGENT_CREATES, AlreadyCommitted, messageScope, TRIGGER_CREATES, turnScope, type MutationKey, type MutationResult } from "./store/mutation-receipt.js";
import type { RunOrigin } from "./agent-rows.js";
import { ApiError } from "./errors.js";
import { uuidv7 } from "./ids.js";
import { idempotencyMismatch as mismatch, RUN_ID_RESERVATION_STALE_MS } from "./runs-over-store.js";
import type { Store } from "./store/index.js";
import type { ReplayAnswer, ReplayRecords, ReplayWindow } from "./store/replay-records.js";
import { shownTrigger } from "./trigger-adapters.js";
import { SEALED_FIELD, SEALED_MASK } from "./trigger-composio.js";
import { IDEMPOTENCY_TTL_S, isObject, type Json, stable } from "./validate.js";
import { scopedSlot, slotPath } from "./workspace-scope.js";

const sha256Hex = (text: string) => createHash("sha256").update(text).digest("hex");
/** The header that makes a run create a read of what its Idempotency-Key holds (replayonly/1), as its words name it, and
 *  lower case, as Node keeps request headers. */
const REPLAY_ONLY_NAME = "AgentRun-Replay-Only";
const REPLAY_ONLY_HEADER = "agentrun-replay-only";
/** The settings rows that mark a run create at work under a key (keyAtWork): `<prefix><origin>.<request>`. */
const KEY_AT_WORK = "idempotency.at_work.";

/** The id a keyed request gives what it makes, the same for each request that took the key after the last one's server went
 *  down, so together they make one thing. `again`: one did before this one, so it may be there already. */
export type Making = { readonly id: string; readonly again: boolean };
type CreateAnswer = { status: number; body: unknown; headers?: Record<string, string> };
export type Kept = { fingerprint: string; at: number; answer?: { status: number; body: unknown; headers: Record<string, string> } };

/** A kept answer as its replay sends it, by the route its key was used on: a trigger create's (POST /triggers) with its
 *  source as a read answers it now (shownTrigger); every other route's as it was, a run's input above all. */
export const replayed = (path: string, body: unknown): unknown => (path === "/triggers" ? shownTrigger(body) : body);

const slotOf = (path: string, key: string): string => `${path}\n${key}`;
/** A run create's key as the store records it with the run it starts (its origin): the key's slot, hashed. */
const originOf = (slot: string): string => `idk_${sha256Hex(slot).slice(0, 32)}`;
/** The origin of a POST /runs sent under `key` by the request being served, in its workspace. */
export const runOriginOf = (key: string): string => originOf(scopedSlot(slotOf("/runs", key)));
/** The runs, agents and trigger a kept answer names, by its request's path and its body (namesForgotten's rule, and a
 *  trigger create's trigger): what a delete forgets it by, and what a sealed field masks it by. */
export const namesOf = (path: string, body: unknown): string[] => {
  const names = new Set<string>();
  const named = /^\/(runs|agents)\/([^/]+)\//.exec(path);
  if (named) names.add(`${named[1] === "runs" ? "run" : "agent"}:${named[2]}`);
  if (isObject(body)) {
    if (typeof body.run_id === "string") names.add(`run:${body.run_id}`);
    if (typeof body.agent_id === "string") names.add(`agent:${body.agent_id}`);
    if (path === "/triggers" && typeof body.id === "string") names.add(`trigger:${body.id}`);
  }
  return [...names].sort();
};
/** How often a server removes the store's replay rows past their window, at most. */
const SWEEP_EVERY_MS = 60_000;
const inProgress = () => new ApiError("idempotency_in_progress", "the first request with this Idempotency-Key is still in flight", { retry_after_ms: 500 });

interface IdempotencyDeps {
  idempotency: Map<string, Kept>;
  keptFile: string;
  fingerprintOf(text: string): string;
  settings: Pick<Store["settings"], "put" | "removeIf" | "all">;
  beforeKeep(path: string, answer: unknown): void | Promise<void>;
  keyAtWorkAt(step: "mark" | "work" | "unmark", mark: string): void | Promise<void>;
  linkOrigin(req: IncomingMessage): string;
  runOfOrigin(origin: string): Promise<{ runId: string } | undefined>;
  readRun(runId: string, req: IncomingMessage): Promise<unknown>;
  /** What a keyed create committed under its key (store.mutationReceipt). */
  receiptOf(key: MutationKey): Promise<MutationResult | undefined>;
  /** On Postgres: the store's replay rows (store/replay-records.ts), every server's, which answer every keyed request in
   *  place of the map: a pending row while a request works (renewed every third of `leaseMs`, taken over once that long
   *  passes unrenewed), then its answer. The map and its file are still written, so a build that reads only the file
   *  replays this one's answers after a rollback. The request's answer does not wait for that write. `kept`: a test's seam, awaited once an answer is kept in the store. */
  replays?: { readonly records: ReplayRecords; readonly leaseMs: number; readonly kept?: (path: string) => void | Promise<void> };
}

/** One save chain and one set of forgotten names per server. Startup and trigger
 *  masking use the same map and save through the same chain as live requests. */
export function createIdempotency({
  idempotency, keptFile, fingerprintOf, settings, beforeKeep, keyAtWorkAt, linkOrigin, runOfOrigin, readRun, receiptOf, replays,
}: IdempotencyDeps) {
  const window: ReplayWindow = { ttlMs: IDEMPOTENCY_TTL_S * 1000, leaseMs: replays?.leaseMs ?? 0 };
  /** The store row a slot's answer is kept in: the slot, hashed (it holds the key). */
  const rowOf = (slot: string): string => sha256Hex(slot);
  /** The slots whose answer this server kept in the map but could not write to the store, with the owner of their pending
   *  row: a retry here replays the map's answer while that row is still the one this server left. */
  const unkept = new Map<string, string>();
  let swept = 0;
  const sweepStore = (now: number) => {
    if (!replays || now - swept < SWEEP_EVERY_MS) return;
    swept = now;
    void replays.records.sweep(window).catch(() => undefined);
  };
  const said = (what: string) => (error: unknown) => void process.stderr.write(`agentrun-serve: idempotency ${what}: ${error instanceof Error ? error.message : String(error)}\n`);
  // The file is written whole, one write at a time. A write reads the map when it starts, so a caller's change is in any
  // write that starts after its call: every caller that comes while one write runs shares the one write queued behind it,
  // and N keyed requests at once cost two writes, not N. A failed write rejects the callers that shared it; the next
  // starts from a settled chain and writes every kept key.
  let writing: Promise<void> | undefined;
  let queued: Promise<void> | undefined;
  const keep = (): Promise<void> => {
    if (queued) return queued;
    const next: Promise<void> = (writing ?? Promise.resolve())
      .catch(() => undefined)
      .then(async () => {
        // From here a new caller queues behind this write: the map is read below, before the first wait.
        queued = undefined;
        writing = next;
        const entries = [...idempotency].filter(([, v]) => v.answer);
        await writeFile(`${keptFile}.partial`, JSON.stringify({ version: 1, entries }), { mode: 0o600 });
        await rename(`${keptFile}.partial`, keptFile);
      })
      .finally(() => {
        if (writing === next) writing = undefined;
      });
    queued = next;
    return next;
  };
  /** Settles once no write of the file is running or queued: a server's stop waits for it, so the file holds the last
   *  answer it gave. */
  const keepSettled = async (): Promise<void> => {
    while (queued || writing) await (queued ?? writing)!.catch(() => undefined);
  };

  /** The runs and agents a delete forgot the kept answers of (forgetKept), as "run:<id>" or "agent:<id>", with when: kept
   *  as long as a request under a key could still be at work (IDEMPOTENCY_TTL_S). */
  const forgotten = new Map<string, number>();
  /** Whether a kept answer, by its request's path and its body, names run or agent `id`. */
  const namesForgotten = (kind: "run" | "agent", id: string, path: string, body: unknown): boolean =>
    path.startsWith(`/${kind}s/${id}/`) || (isObject(body) && body[kind === "run" ? "run_id" : "agent_id"] === id);
  /** Whether an answer, by its request's path and its body, names a run or an agent a delete forgot. */
  const keptForgotten = (path: string, body: unknown): boolean => {
    const named = /^\/(runs|agents)\/([^/]+)\//.exec(path);
    if (named && forgotten.has(`${named[1] === "runs" ? "run" : "agent"}:${named[2]}`)) return true;
    if (!isObject(body)) return false;
    return (typeof body.run_id === "string" && forgotten.has(`run:${body.run_id}`)) || (typeof body.agent_id === "string" && forgotten.has(`agent:${body.agent_id}`));
  };
  /** The answers kept under idempotency keys (the in-memory map and its file) that name run or agent `id`, by the request's
   *  path and the answer's body, dropped and the file written again: a deleted agent's and its runs' (agent-delete.ts). The
   *  file is written every time, dropped or not: a save that failed before left the file holding answers memory no longer has,
   *  so a retry that found nothing to drop still writes it (a restart in between reads them from the file again). A
   *  failed write throws, and the delete stops before the rows that name them go. The run or agent is noted as forgotten
   *  first (`forgotten`): a request under a key still at work when this passed keeps no answer naming it (idempotent). */
  const forgetKept = async (kind: "run" | "agent", id: string): Promise<void> => {
    forgotten.set(`${kind}:${id}`, Date.now());
    // Every server's answers that name it, and the name noted forgotten in the same transaction (store/replay-records.ts).
    if (replays) await replays.records.forget(`${kind}:${id}`);
    for (const [slot, one] of idempotency) if (namesForgotten(kind, id, slotPath(slot), one.answer?.body)) idempotency.delete(slot);
    await keep();
  };

  /** A kept answer, replayed to `req`: its console page (a run's or an agent's console_url) at the address this request
   *  reached (linkOrigin), not the first request's. */
  const pageFor = (req: IncomingMessage, body: unknown): unknown => {
    if (!isObject(body) || typeof body.console_url !== "string") return body;
    const at = body.console_url.indexOf("/#/");
    return at < 0 ? body : { ...body, console_url: `${linkOrigin(req)}${body.console_url.slice(at)}` };
  };
  /** A kept answer as a retry under its key gets it: its console page at this request's address, marked replayed. */
  const replayOf = (req: IncomingMessage, answer: ReplayAnswer) => ({ ...answer, body: pageFor(req, answer.body), headers: { ...answer.headers, "idempotent-replayed": "true" } });
  /** The kept answers and forgotten names older than IDEMPOTENCY_TTL_S, dropped. */
  const sweepKept = (now: number): void => {
    for (const [k, v] of idempotency) if (now - v.at > IDEMPOTENCY_TTL_S * 1000) idempotency.delete(k);
    for (const [k, at] of forgotten) if (now - at > IDEMPOTENCY_TTL_S * 1000) forgotten.delete(k);
  };
  /** A request's Idempotency-Key, undefined when it sends none; one that is not 1 to 255 characters is 400. */
  const keyOf = (req: IncomingMessage): string | undefined => {
    const key = req.headers["idempotency-key"];
    if (key === undefined) return undefined;
    if (typeof key !== "string" || key.length < 1 || key.length > 255) throw new ApiError("bad_request", "Idempotency-Key is 1 to 255 characters");
    return key;
  };

  /** Replays the first answer to a create with the same key and body; another body is a mismatch. `work` gets the key's
   *  origin (its slot and the body, hashed) for a create the agent store records with the run it starts, and on Postgres
   *  the id to give what it makes where no store row records that (Making). */
  async function idempotent(req: IncomingMessage, path: string, body: Json, work: (origin?: RunOrigin, making?: Making) => Promise<{ status: number; body: unknown; headers?: Record<string, string> }>) {
    const key = keyOf(req);
    if (key === undefined) return work();
    // A scoped request's keys are its workspace's alone (workspace-scope.ts): another's key never replays here.
    const slot = scopedSlot(slotOf(path, key));
    const text = stable(body);
    const fingerprint = fingerprintOf(text);
    const now = Date.now();
    sweepKept(now);
    if (replays) return durably(req, path, slot, text, fingerprint, now, work);
    const known = idempotency.get(slot);
    if (known) {
      if (known.fingerprint !== fingerprint) throw mismatch();
      if (!known.answer) throw inProgress();
      return { ...known.answer, body: pageFor(req, known.answer.body), headers: { ...known.answer.headers, "idempotent-replayed": "true" } };
    }
    idempotency.set(slot, { fingerprint, at: now });
    let answer: { status: number; body: unknown; headers?: Record<string, string> };
    try {
      // The run's origin keeps the SHA-256 it always has: a run the store made under a key before this start compares to it.
      answer = await work({ key: originOf(slot), fingerprint: sha256Hex(text) });
    } catch (error) {
      idempotency.delete(slot);
      throw error;
    }
    await beforeKeep(path, answer.body);
    // A DELETE /agents/{id} that forgot the run or agent this answer names while the work was in flight (forgetKept): the
    // key keeps no answer, so it never replays a deleted run, even after a restart. The request's own answer is given.
    // Read and dropped with no wait in between, so no sweep comes between them.
    if (keptForgotten(path, answer.body)) {
      idempotency.delete(slot);
      return answer;
    }
    // The work happened, so the key keeps its answer in memory even when the file write fails: a retry replays it
    // instead of doing the work twice. Only a restart before the next good save loses it, and a run's create not even
    // then: the store keeps its run under the key's origin.
    idempotency.set(slot, { fingerprint, at: now, answer: { status: answer.status, body: replayed(path, answer.body), headers: answer.headers ?? {} } });
    await keep().catch((error: Error) => void process.stderr.write(`agentrun-serve: idempotency save: ${error.message}\n`));
    return answer;
  }

  /** idempotent() on Postgres: the slot taken in the store, so one request under the key works at a time on every server
   *  and a retry anywhere replays its answer. The answer is kept in the store in one transaction once the work is done; a
   *  work that commits its own receipt with its effect (a run's origin, a pause's command, a guarded message's receipt)
   *  needs none to be recognized after a crash between the two. The map and the file are written after it, for a rollback, and the answer does not wait for the file. */
  async function durably(req: IncomingMessage, path: string, slot: string, text: string, fingerprint: string, now: number, work: (origin?: RunOrigin, making?: Making) => Promise<{ status: number; body: unknown; headers?: Record<string, string> }>) {
    const { records, kept } = replays!;
    const row = rowOf(slot);
    sweepStore(now);
    const take = await records.take(row, { path, fingerprint }, window);
    if (!take.taken) {
      const { record } = take;
      if (record.fingerprint !== fingerprint) throw mismatch();
      if (record.state === "answered") return replayOf(req, record.answer);
      const mine = idempotency.get(slot);
      if (unkept.get(slot) === record.owner && mine?.answer && mine.fingerprint === fingerprint) return replayOf(req, mine.answer);
      throw inProgress();
    }
    // A slot this server answered but the store refused to keep (unkept), taken again once that pending row's lease ran
    // out: the work is done, so its answer is saved under the new row, from its own start so its window ends when it would
    // have, and replayed, never worked a second time. A save
    // refused again stays unkept under the new row. A delete that forgot a name it names meanwhile frees the key: the
    // retry is refused as in progress, and the next one finds the slot empty, as after any forgotten answer.
    const mine = idempotency.get(slot);
    if (unkept.has(slot) && mine?.answer && mine.fingerprint === fingerprint) {
      const saved = await records.answer(row, take.owner, { answer: mine.answer, names: namesOf(path, mine.answer.body) }, window, mine.at).catch((error: unknown) => {
        said("store save")(error);
        return "failed" as const;
      });
      if (saved === "kept") {
        unkept.delete(slot);
        await kept?.(path);
        return replayOf(req, mine.answer);
      }
      if (saved === "failed") {
        unkept.set(slot, take.owner);
        return replayOf(req, mine.answer);
      }
      if (saved === "forgotten") {
        unkept.delete(slot);
        idempotency.delete(slot);
      }
      throw inProgress();
    }
    unkept.delete(slot);
    const lease = setInterval(() => void records.renew(row, take.owner).catch(() => undefined), Math.max(1, Math.floor(window.leaseMs / 3)));
    lease.unref();
    let answer: { status: number; body: unknown; headers?: Record<string, string> };
    let answered: ReplayAnswer;
    let outcome: "kept" | "lost" | "forgotten" | "failed";
    try {
      try {
        // Of the server's key too, so a caller's key does not tell the id.
        const id = uuidv7({ at: take.first, bytes: Buffer.from(fingerprintOf(`id\n${slot}`), "hex") });
        answer = await work({ key: originOf(slot), fingerprint: sha256Hex(text) }, { id, again: take.first !== take.started });
      } catch (error) {
        await records.release(row, take.owner).catch(said("release"));
        throw error;
      }
      await beforeKeep(path, answer.body);
      answered = { status: answer.status, body: replayed(path, answer.body), headers: answer.headers ?? {} };
      outcome = await records.answer(row, take.owner, { answer: answered, names: namesOf(path, answer.body) }, window).catch((error: unknown) => {
        said("store save")(error);
        return "failed" as const;
      });
    } finally {
      clearInterval(lease);
    }
    if (outcome === "kept") await kept?.(path);
    // A run or agent a delete forgot while the work was in flight: no server keeps this answer. The request's own is given.
    if (outcome === "forgotten" || keptForgotten(path, answer.body)) {
      idempotency.delete(slot);
      return answer;
    }
    // Kept in memory and in the file whatever the store said: a save the store refused still replays here while this
    // server's pending row holds the slot (unkept), and the file is what a rollback reads. An answer the store kept does
    // not wait for the file: a whole-file write per request would make every keyed request on the server wait in one
    // line. One the store refused waits: the file is then its only record past a crash (the start's import keeps it).
    if (outcome === "failed") unkept.set(slot, take.owner);
    idempotency.set(slot, { fingerprint, at: now, answer: { ...answered, headers: { ...answered.headers } } });
    const saved = keep().catch((error: Error) => void process.stderr.write(`agentrun-serve: idempotency save: ${error.message}\n`));
    if (outcome === "failed") await saved;
    return answer;
  }

  /** On Postgres, the file's kept answers written to the store (store/replay-records.ts import) at the start, after the
   *  start's rewrite of them: each still within its window, where its slot holds nothing and none of its names was
   *  forgotten. Runs at every start; an entry already there is skipped, so one cut short or run again writes each once.
   *  Then every store answer that names a purged run or agent is forgotten (forgetPurged). */
  async function importKept(): Promise<{ imported: number; skipped: number }> {
    if (!replays) return { imported: 0, skipped: 0 };
    const entries = [...idempotency].flatMap(([slot, v]) => v.answer
      ? [{ slot: rowOf(slot), path: slotPath(slot), fingerprint: v.fingerprint, at: v.at, answer: v.answer, names: namesOf(slotPath(slot), v.answer.body) }]
      : []);
    const imported = await replays.records.import(entries, window);
    // A rollback to a build that keeps answers only in its file purged runs and agents without forgetting the store's
    // answers that name them: forgotten here, before the first request.
    await replays.records.forgetPurged();
    return imported;
  }

  /** `work`, a run create (POST /runs, POST /agents/{agent_id}/runs) sent under an Idempotency-Key, marked as at work in the
   *  store from before its body is read until it answers: one settings row per request, under its key's origin. A
   *  replay-only read (replayOnly) on any server on the store answers 409 idempotency_in_progress while one is there,
   *  through the version's save and the run's insert, which a create does before the key's kept answer exists. A request
   *  with no key, or a key idempotent() refuses, is not marked.
   *  The mark never decides the create: a write the store refuses is logged and the create goes on unmarked, started once
   *  as it would be marked (a read on another server finds no mark then, and answers 404 until the run is in the store);
   *  a removal the store refuses is logged and the create answers as it would have. The removal is tried on every exit,
   *  a create that throws included; a mark it could not remove is stale RUN_ID_RESERVATION_STALE_MS after it was written,
   *  so a read answers 409 for it no longer than that, and none at all once the key's run is in the store. */
  async function keyAtWork<T>(req: IncomingMessage, path: string, work: () => Promise<T>): Promise<T> {
    let key: string | undefined;
    try {
      key = keyOf(req);
    } catch {
      return work();
    }
    if (key === undefined) return work();
    const mark = `${KEY_AT_WORK}${originOf(scopedSlot(slotOf(path, key)))}.${randomUUID()}`;
    const at = { at: Date.now() };
    const said = (step: string) => (error: unknown) => void process.stderr.write(`agentrun-serve: idempotency at-work ${step}: ${error instanceof Error ? error.message : String(error)}\n`);
    await (async () => {
      await keyAtWorkAt("mark", mark);
      await settings.put(mark, at);
    })().catch(said("mark"));
    try {
      await keyAtWorkAt("work", mark);
      return await work();
    } finally {
      // Tried even when the write failed: a write the store made before it failed to answer is removed all the same.
      await (async () => {
        await keyAtWorkAt("unmark", mark);
        await settings.removeIf(mark, at);
      })().catch(said("unmark"));
    }
  }
  /** A run create sent with `AgentRun-Replay-Only: true` (replayonly/1): the answer its Idempotency-Key holds at `path`,
   *  read, never made. Its body is not read, and nothing is checked, saved, held or started: no agent, revision, run,
   *  computer or folder. It answers what a retry under the key with the first body would get, as the key holds it now:
   *   - the kept answer, marked replayed, with `input` null (the read holds no body to give it back to, inputAsSent);
   *   - else the run the store started under the key (its origin), as it reads now, 202 and marked replayed, `input` null:
   *     a key starts one run at most, so a create still at work under it can only answer that run;
   *   - else, while a create under the key is at work on any server on the store (keyAtWork) or in this one's map,
   *     409 idempotency_in_progress, retryable;
   *   - else 404 not_found: no run was started under the key.
   *  The body is the run's read (GET /runs/{run_id}): it holds none of the launch secrets its create was handed (mcp_auth,
   *  model_key, keys: sealed with its launch, handedLaunchSecrets), and its words are cut of their values.
   *  The key's slot is the create's own (the route's path, the request's workspace), and so is its origin, the slot hashed:
   *  a key sent in another workspace or to the other create route holds no kept answer and no run here. A mark older than RUN_ID_RESERVATION_STALE_MS is one a server left
   *  when it went down mid-create: it holds nothing, and the read removes it. */
  async function replayOnly(req: IncomingMessage, path: string): Promise<{ status: number; body: unknown; headers: Record<string, string> }> {
    if (req.headers[REPLAY_ONLY_HEADER] !== "true") throw new ApiError("bad_request", `${REPLAY_ONLY_NAME} is "true" or absent`);
    const key = keyOf(req);
    if (key === undefined) throw new ApiError("bad_request", `${REPLAY_ONLY_NAME} reads the answer kept under an Idempotency-Key: send the create's key`);
    const slot = scopedSlot(slotOf(path, key));
    const now = Date.now();
    sweepKept(now);
    // On Postgres the store's row, any server's: a pending one is a create at work.
    const stored = replays && (await replays.records.read(rowOf(slot), window));
    const known = replays ? stored && (stored.state === "answered" ? { answer: stored.answer } : {}) : idempotency.get(slot);
    const read = (body: unknown): unknown => (isObject(body) ? { ...body, input: null } : body);
    if (known?.answer) return { status: known.answer.status, body: read(pageFor(req, known.answer.body)), headers: { ...known.answer.headers, "idempotent-replayed": "true" } };
    const origin = originOf(slot);
    // Read before the run: a create that ends between the two reads has its run in the store by then.
    const marks = await settings.all({ prefix: `${KEY_AT_WORK}${origin}.` });
    const stale = marks.filter((row) => !(isObject(row.value) && typeof row.value.at === "number" && now - row.value.at <= RUN_ID_RESERVATION_STALE_MS));
    await Promise.all(stale.map((row) => settings.removeIf(row.key, row.value).catch(() => false)));
    const first = await runOfOrigin(origin);
    const view = first && (await readRun(first.runId, req));
    if (first && view) return { status: 202, body: read(view), headers: { location: `/v2/runs/${first.runId}`, "idempotent-replayed": "true" } };
    if (known || marks.length > stale.length) throw inProgress();
    throw new ApiError("not_found", "no run was started under this Idempotency-Key");
  }

  /** POST /agents/{agent_id}/runs and POST /runs: with `AgentRun-Replay-Only` a read of what its Idempotency-Key holds
   *  (replayOnly), else the run's start, marked at work under its key while it runs (keyAtWork). */
  async function keyedCreate<T>(req: IncomingMessage, path: string, start: () => Promise<T>) {
    if (req.headers[REPLAY_ONLY_HEADER] !== undefined) return replayOnly(req, path);
    return keyAtWork(req, path, start);
  }

  /** idempotent() for a create that makes an agent (POST /agents, a template's apply) or a trigger. `make` writes `receipt` in the transaction that makes it,
   *  so a retry whose first answer was lost (the server went down before it kept it) finds what the first request made and
   *  answers it through `again`, as it reads now, marked replayed: never a second one. A key whose trigger was deleted since
   *  answers what `again` throws for it (404), and makes no other. `again` answers undefined for one that was undone (a
   *  template's apply that failed after it made its agent): the key makes another, under a receipt of its own. */
  async function keyedMake(req: IncomingMessage, path: string, body: Json, make: (receipt?: MutationKey) => Promise<CreateAnswer>, again: (id: string) => Promise<CreateAnswer | undefined>) {
    const key = keyOf(req);
    if (key === undefined) return make();
    const first: MutationKey = {
      scope: path === "/triggers" ? TRIGGER_CREATES : AGENT_CREATES,
      key: sha256Hex(scopedSlot(slotOf(path, key))),
      fingerprint: `v1:${fingerprintOf(stable(body))}`,
      lifetimeMs: IDEMPOTENCY_TTL_S * 1000,
    };
    const idOf = (saved: MutationResult) => (saved.answer.body as { id: string }).id;
    const replay = async (saved: MutationResult): Promise<CreateAnswer | undefined> => {
      if (saved.fingerprint !== first.fingerprint) throw mismatch();
      const answer = await again(idOf(saved));
      return answer && { ...answer, headers: { ...answer.headers, "idempotent-replayed": "true" } };
    };
    return idempotent(req, path, body, async () => {
      let receipt = first;
      for (let saved = await receiptOf(receipt); saved; saved = await receiptOf(receipt)) {
        const answer = await replay(saved);
        if (answer) return answer;
        receipt = { ...first, key: sha256Hex(`${receipt.key}\n${idOf(saved)}`) };
      }
      try {
        return await make(receipt);
      } catch (error) {
        // Another server made it meanwhile, or this one did and failed after the commit: either way it is made. A store
        // that cannot be read now leaves the first failure as the answer.
        const made = error instanceof AlreadyCommitted ? error.result : await receiptOf(receipt).catch(() => undefined);
        const answer = made && await replay(made);
        if (answer) return answer;
        throw error;
      }
    });
  }

  // Reject conflicting bodies before either path can yield to the other. Identical messages
  // and resolution still race in the store.
  const activeMessages = new Map<string, { fingerprint: string; count: number }>();

  // Consult the durable record before asking how a new message would be handled today. Old
  // local records still replay through idempotent during the transition. A committed command
  // wins even if a concurrent sender finished between the lookup and the write.
  async function keyedMessage(
    store: Pick<Store, "mutationReceipt" | "fenceMessage">, req: IncomingMessage, runId: string, body: Json, hosted: boolean,
    write: (key?: MutationKey) => Promise<{ status: number; body: unknown; headers?: Record<string, string> }>,
    turnAction?: "message" | "raise" | "resume",
  ) {
    const path = `/runs/${runId}/messages`;
    const key = keyOf(req);
    const { resolve_only: resolveOnly, ...input } = body;
    if (turnAction && !key) throw new ApiError("bad_request", "A turn command requires an Idempotency-Key.");
    const answer = (body.expect_mode === undefined || body.expect_mode === "answer") && body.question_asked_at !== undefined;
    const guarded = answer || body.expect_mode === "steer" || body.follow_up_after !== undefined;
    // A message that names after_message_id (null: none yet) can be looked up too (durable_after_message). Unguarded by
    // mode, it keeps its first answer as any message does: the store's receipt says the run as it was before the write.
    const recoverable = guarded || body.after_message_id !== undefined;
    if (body.follow_up_after !== undefined && !key) throw new ApiError("bad_request", "follow_up_after requires an Idempotency-Key");
    if (resolveOnly !== undefined && (!key || resolveOnly !== true || !recoverable)) {
      throw new ApiError("bad_request", "resolve_only requires a keyed steer, conditional answer, guarded follow-up or message naming after_message_id, and must be true when supplied");
    }
    if (!key) return write();
    const identity: MutationKey = {
      scope: turnAction ? turnScope(runId) : messageScope(runId),
      key: sha256Hex(scopedSlot(slotOf(path, key))),
      fingerprint: "v1:" + fingerprintOf(stable(turnAction ? { action: turnAction, input } : input)),
      // One lifetime for all of a run's messages: a write clears the run's receipts older than its own (reserveReceipt).
      lifetimeMs: turnAction ? null : (hosted ? 7 : 1) * IDEMPOTENCY_TTL_S * 1000,
    };
    const refused = () => new ApiError("precondition_failed", "The message was not admitted for this turn.", { details: { reason: answer ? "question_not_pending" : "mode_not_expected" } });
    const replay = (saved: MutationResult) => {
      if (saved.fingerprint !== identity.fingerprint) throw mismatch();
      if (saved.commandId === null) throw refused();
      return { ...saved.answer, headers: { "idempotent-replayed": "true" } };
    };
    // Old answers may only exist in the file. Never fence a key that the old server accepted.
    const slot = scopedSlot(slotOf(path, key));
    const stored = turnAction || !replays ? undefined : await replays.records.read(rowOf(slot), window);
    const prior = turnAction ? undefined : replays ? stored?.state === "answered" ? { fingerprint: stored.fingerprint, at: Date.now(), answer: stored.answer } : undefined : idempotency.get(slot);
    if (prior?.answer && Date.now() - prior.at <= IDEMPOTENCY_TTL_S * 1000) {
      if (prior.fingerprint !== fingerprintOf(stable(input))) throw mismatch();
      return { ...prior.answer, headers: { ...prior.answer.headers, "idempotent-replayed": "true" } };
    }
    const active = activeMessages.get(identity.key) ?? { fingerprint: identity.fingerprint, count: 0 };
    if (active.fingerprint !== identity.fingerprint) throw mismatch();
    active.count++;
    activeMessages.set(identity.key, active);
    try {
      if (resolveOnly === true) {
        const settled = await store.fenceMessage(runId, identity);
        if (!settled) throw refused();
        return replay(settled);
      }
      const saved = await store.mutationReceipt(identity);
      if (saved) return replay(saved);
      try {
        // A guarded message is entirely store-backed. Any other keeps its kept answer too, which holds what the first
        // request was told; its receipt, written with its command, is what a retry reads when that answer was lost.
        if (guarded || turnAction) return await write(identity);
        return await idempotent(req, path, body, () => write(identity));
      } catch (error) {
        if (error instanceof AlreadyCommitted) return replay(error.result);
        // The other request may have finished the turn before this one checked its mode.
        const raced = guarded && error instanceof ApiError && (error.extra.details?.reason === "mode_not_expected" || (answer && error.extra.details?.reason === "question_not_pending"))
          ? await store.fenceMessage(runId, identity)
          : await store.mutationReceipt(identity);
        if (raced) return replay(raced);
        throw error;
      }
    } finally {
      if (--active.count === 0) activeMessages.delete(identity.key);
    }
  }

  type Mask = (config: Json) => { config: Json; sealed: string[] } | undefined;
  /** Trigger `id`'s create answer `body` with the masking rule applied, or undefined when it is another answer or the rule
   *  changes nothing. */
  const maskedBody = (id: string, body: unknown, mask: Mask): Json | undefined => {
    if (!isObject(body) || body.id !== id || !isObject(body.source) || !isObject(body.source.config)) return undefined;
    const masked = mask(body.source.config);
    if (masked === undefined) return undefined;
    const { config, sealed } = masked;
    return { ...body, source: { ...body.source, config, [SEALED_FIELD]: sealed } } as Json;
  };

  /** Apply the trigger's masking rule to each matching answer and return the slots the caller needs to save. */
  function maskTriggerAnswers(id: string, mask: Mask): string[] {
    const changed: string[] = [];
    for (const [slot, v] of idempotency) {
      const body = v.answer && maskedBody(id, v.answer.body, mask);
      if (!v.answer || body === undefined) continue;
      idempotency.set(slot, { ...v, answer: { ...v.answer, body } });
      changed.push(slot);
    }
    return changed;
  }

  /** On Postgres, the rule applied to each of the store's answers that name trigger `id` (store/replay-records.ts named),
   *  every server's: how many it rewrote. */
  async function maskStored(id: string, mask: Mask): Promise<number> {
    if (!replays) return 0;
    let rewritten = 0;
    // Each answer masked as it is when its rewrite holds its slot, never as the list read it: two maskings at once (a
    // delete's and a seal's) each start from the other's.
    for (const { slot } of await replays.records.named(`trigger:${id}`, window)) {
      const changed = await replays.records.rewrite(slot, (answer) => {
        const body = maskedBody(id, answer.body, mask);
        return body === undefined ? undefined : { ...answer, body };
      });
      if (changed) rewritten++;
    }
    return rewritten;
  }

  /** The rule that masks each field `source` keeps sealed (sealed_config) still in the clear. */
  const sealedRule = (source: Record<string, unknown>): Mask => {
    const fields = Array.isArray(source[SEALED_FIELD]) ? (source[SEALED_FIELD] as unknown[]).filter((name): name is string => typeof name === "string") : [];
    return (current) => {
      const config: Record<string, unknown> = { ...current };
      const hit = fields.filter((name) => Object.hasOwn(config, name) && config[name] !== SEALED_MASK);
      if (!hit.length) return undefined;
      for (const name of hit) config[name] = SEALED_MASK;
      return { config, sealed: fields };
    };
  };
  /** The rule for a trigger that is gone (deleted, or not read): no trigger is left to say which of its fields are sealed,
   *  so every field is masked. A replay of a deleted trigger's create needs none of its values. */
  const goneRule: Mask = (current) => {
    const names = Object.keys(current);
    if (names.every((name) => current[name] === SEALED_MASK)) return undefined;
    const config = Object.fromEntries(names.map((name) => [name, SEALED_MASK]));
    return { config, sealed: names };
  };

  /** The records kept under an Idempotency-Key (their slots) that answered trigger `id`'s create with a field `source`
   *  keeps sealed still in the clear, each masked in the map now (not saved: the caller saves). */
  const maskCached = (id: string, source: Record<string, unknown>): string[] => maskTriggerAnswers(id, sealedRule(source));

  /** The records answering trigger `id`'s create once the trigger is gone, every field of each answer's config masked in
   *  the map (not saved: the caller saves). */
  const maskCachedGone = (id: string): string[] => maskTriggerAnswers(id, goneRule);

  /** Trigger `id`'s create answer kept under an Idempotency-Key, its fields `source` now seals (sealed_config) masked: the
   *  after-start seal by the events' schemas finds fields the name rule (shownTrigger, at the start's rewrite of the
   *  records) does not, and a replay must not hand one back. The file is written again when one changed, and on Postgres
   *  the store's answers are rewritten. Answers how many store answers it rewrote. */
  const cachedMasked = async (id: string, source: Record<string, unknown>): Promise<number> => masked(maskCached(id, source).length > 0, id, sealedRule(source));

  /** Trigger `id`'s create answers once the trigger is gone, masked whole (goneRule) in the map, its file and on Postgres
   *  the store. Answers how many store answers it rewrote. */
  const cachedMaskedGone = async (id: string): Promise<number> => masked(maskCachedGone(id).length > 0, id, goneRule);
  /** The store's answers masked by `mask` (on Postgres), then the file written again when the map changed: the map is
   *  masked first, so a failed write leaves the next save to write it masked. */
  const masked = async (changed: boolean, id: string, mask: Mask): Promise<number> => {
    const rewritten = await maskStored(id, mask);
    if (changed) await keep();
    return rewritten;
  };

  /** On Postgres, the ids of the triggers whose create answers the store keeps (each to check against its trigger at the
   *  start); none elsewhere. */
  const storedTriggers = async (): Promise<string[]> => (replays ? replays.records.namesOf("trigger") : []);

  return { keep, keepSettled, forgetKept, idempotent, keyedCreate, keyedMake, keyedMessage, maskCached, maskCachedGone, cachedMasked, cachedMaskedGone, storedTriggers, importKept };
}
