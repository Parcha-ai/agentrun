import { createHash, randomUUID } from "node:crypto";
import { rename, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { AlreadyCommitted, messageScope, turnScope, type MutationKey, type MutationResult } from "./store/mutation-receipt.js";
import type { RunOrigin } from "./agent-rows.js";
import { ApiError } from "./errors.js";
import { idempotencyMismatch as mismatch, RUN_ID_RESERVATION_STALE_MS } from "./runs-over-store.js";
import type { Store } from "./store/index.js";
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

export type Kept = { fingerprint: string; at: number; answer?: { status: number; body: unknown; headers: Record<string, string> } };

/** A kept answer as its replay sends it, by the route its key was used on: a trigger create's (POST /triggers) with its
 *  source as a read answers it now (shownTrigger); every other route's as it was, a run's input above all. */
export const replayed = (path: string, body: unknown): unknown => (path === "/triggers" ? shownTrigger(body) : body);

const slotOf = (path: string, key: string): string => `${path}\n${key}`;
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
}

/** One save chain and one set of forgotten names per server. Startup and trigger
 *  masking use the same map and save through the same chain as live requests. */
export function createIdempotency({
  idempotency, keptFile, fingerprintOf, settings, beforeKeep, keyAtWorkAt, linkOrigin, runOfOrigin, readRun,
}: IdempotencyDeps) {
  // A failed save rejects only its own caller: the next save starts from a settled chain and writes every kept key.
  let saving: Promise<void> = Promise.resolve();
  const keep = () =>
    (saving = saving
      .catch(() => undefined)
      .then(async () => {
        const entries = [...idempotency].filter(([, v]) => v.answer);
        await writeFile(`${keptFile}.partial`, JSON.stringify({ version: 1, entries }), { mode: 0o600 });
        await rename(`${keptFile}.partial`, keptFile);
      }));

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
   *  origin (its slot and the body, hashed) for a create the agent store records with the run it starts. */
  async function idempotent(req: IncomingMessage, path: string, body: Json, work: (origin?: RunOrigin) => Promise<{ status: number; body: unknown; headers?: Record<string, string> }>) {
    const key = keyOf(req);
    if (key === undefined) return work();
    // A scoped request's keys are its workspace's alone (workspace-scope.ts): another's key never replays here.
    const slot = scopedSlot(slotOf(path, key));
    const text = stable(body);
    const fingerprint = fingerprintOf(text);
    const now = Date.now();
    sweepKept(now);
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

  /** A run create's key as the store records it with the run it starts (its origin): the key's slot, hashed. */
  const originOf = (slot: string): string => `idk_${sha256Hex(slot).slice(0, 32)}`;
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
    const known = idempotency.get(slot);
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

  // While other message modes use the local file, reject conflicting bodies before either
  // path can yield to the other. Identical steers and resolution still race in the store.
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
    if (body.follow_up_after !== undefined && !key) throw new ApiError("bad_request", "follow_up_after requires an Idempotency-Key");
    if (resolveOnly !== undefined && (!key || resolveOnly !== true || !guarded)) {
      throw new ApiError("bad_request", "resolve_only requires a keyed steer, conditional answer or guarded follow-up and must be true when supplied");
    }
    if (!key) return write();
    const identity: MutationKey = {
      scope: turnAction ? turnScope(runId) : messageScope(runId),
      key: sha256Hex(scopedSlot(slotOf(path, key))),
      fingerprint: "v1:" + fingerprintOf(stable(turnAction ? { action: turnAction, input } : input)),
      lifetimeMs: turnAction ? null : (hosted ? 7 : 1) * IDEMPOTENCY_TTL_S * 1000,
    };
    const refused = () => new ApiError("precondition_failed", "The message was not admitted for this turn.", { details: { reason: answer ? "question_not_pending" : "mode_not_expected" } });
    const replay = (saved: MutationResult) => {
      if (saved.fingerprint !== identity.fingerprint) throw mismatch();
      if (saved.commandId === null) throw refused();
      return { ...saved.answer, headers: { "idempotent-replayed": "true" } };
    };
    // Old answers may only exist in the file. Never fence a key that the old server accepted.
    const prior = turnAction ? undefined : idempotency.get(scopedSlot(slotOf(path, key)));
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
        // A guarded message is entirely store-backed. The local file remains only for unconverted modes.
        if (guarded || turnAction) return await write(identity);
        return await idempotent(req, path, body, () => write());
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

  /** Apply the trigger's masking rule to each matching answer and return the slots the caller needs to save. */
  function maskTriggerAnswers(id: string, mask: (config: Json) => { config: Json; sealed: string[] } | undefined): string[] {
    const changed: string[] = [];
    for (const [slot, v] of idempotency) {
      const body = v.answer?.body;
      if (!v.answer || !isObject(body) || body.id !== id || !isObject(body.source) || !isObject(body.source.config)) continue;
      const masked = mask(body.source.config);
      if (masked === undefined) continue;
      const { config, sealed } = masked;
      idempotency.set(slot, { ...v, answer: { ...v.answer, body: { ...body, source: { ...body.source, config, [SEALED_FIELD]: sealed } } } });
      changed.push(slot);
    }
    return changed;
  }

  /** The records kept under an Idempotency-Key (their slots) that answered trigger `id`'s create with a field `source`
   *  keeps sealed still in the clear, each masked in the map now (not saved: the caller saves). */
  function maskCached(id: string, source: Record<string, unknown>): string[] {
    const fields = Array.isArray(source[SEALED_FIELD]) ? (source[SEALED_FIELD] as unknown[]).filter((name): name is string => typeof name === "string") : [];
    return maskTriggerAnswers(id, (current) => {
      const config: Record<string, unknown> = { ...current };
      const hit = fields.filter((name) => Object.hasOwn(config, name) && config[name] !== SEALED_MASK);
      if (!hit.length) return undefined;
      for (const name of hit) config[name] = SEALED_MASK;
      return { config, sealed: fields };
    });
  }

  /** The records answering trigger `id`'s create once the trigger is gone (deleted, or not read): no trigger is left to
   *  say which of its fields are sealed, so every field of each answer's config is masked in the map (not saved: the
   *  caller saves). A replay of a deleted trigger's create needs none of its values. */
  function maskCachedGone(id: string): string[] {
    return maskTriggerAnswers(id, (current) => {
      const names = Object.keys(current);
      if (names.every((name) => current[name] === SEALED_MASK)) return undefined;
      const config = Object.fromEntries(names.map((name) => [name, SEALED_MASK]));
      return { config, sealed: names };
    });
  }

  /** Trigger `id`'s create answer kept under an Idempotency-Key, its fields `source` now seals (sealed_config) masked: the
   *  after-start seal by the events' schemas finds fields the name rule (shownTrigger, at the start's rewrite of the
   *  records) does not, and a replay must not hand one back. The file is written again when one changed. */
  const cachedMasked = async (id: string, source: Record<string, unknown>) => {
    if (maskCached(id, source).length) await keep();
  };

  return { keep, forgetKept, idempotent, keyedCreate, keyedMessage, maskCached, maskCachedGone, cachedMasked };
}
