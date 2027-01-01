import { createHash } from "node:crypto";
import type { ModelPortOptions, ModelReport } from "@parcha/agentrun-kernel";
import { DECISION_SESSION, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { KINDS } from "../runner/journal-kinds.js";
import { claimFence, storeNow } from "./fence.js";
import type { Claim } from "./store.js";
import type { SqliteExecutor, StoreConnection, Tx } from "./sqlite/connection.js";
import { readableJson } from "./sqlite/run-launch.js";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const prefix = "model-report.";
const digest = /^[0-9a-f]{64}$/;
function reportKeysOf(runId: string, key: string, turn: number) {
  const suffix = hash(JSON.stringify([key, turn]));
  return [prefix + runId + "." + suffix, prefix + hash(runId) + "." + suffix] as const;
}

function reportRunId(key: string) {
  const dot = key.lastIndexOf(".");
  if (!key.startsWith(prefix) || dot <= prefix.length || !digest.test(key.slice(dot + 1))) return;
  const id = key.slice(prefix.length, dot);
  // A legacy digest cannot be traced to its run. Only a lookup with the run id can remove it.
  if (!digest.test(id)) return id;
}

// The range alone also includes longer ids such as "run.abc". Require exactly one digest after the prefix.
const inRange = "(key > ? AND key < ? AND length(key) = length(?) + 64)";
const forEitherName = `${inRange} OR ${inRange}`;
function ranges(runId: string) {
  return [runId, hash(runId)].flatMap(id => {
    const start = prefix + id + ".";
    return [start, start + "g", start];
  });
}

type Row = { key: string; entry: number; data: ModelReport };
type Owner = Pick<Claim, "runId" | "epoch" | "runner">;
export interface ModelReports {
  forRun(runId: string): Promise<Row[]>;
  /** The runner saw the journal reject this child process's booking. Resolve its session from the stored record. */
  refusedTurn?(claim: Owner, conversation: number, data: unknown): Promise<void>;
  session(claim: Owner, key: string, log?: (line: string) => void, gone?: AbortSignal): NonNullable<ModelPortOptions["modelReports"]>;
}

const answered = /^answered(?::(?:filtered|error))?(?::over_hold)?$/;
const figure = (n: number) => Number.isFinite(n) && n >= 0;

// Copy fields individually, including nested objects. A turn can also carry notes and provider errors.
function figures(data: ModelReport): ModelReport | undefined {
  const { turn, usd, bookedUsd, tableUsd, rule, servedHost, at } = data;
  if (!Number.isSafeInteger(turn) || turn <= 0 || !figure(usd) || (bookedUsd !== undefined && !figure(bookedUsd)) ||
      (tableUsd != null && !figure(tableUsd))) return;
  const out: ModelReport = { turn, usd };
  if (bookedUsd !== undefined) out.bookedUsd = bookedUsd;
  if (tableUsd !== undefined) out.tableUsd = tableUsd;
  if (data.estimated === true) out.estimated = true;
  if (typeof rule === "string" && answered.test(rule)) out.rule = rule;
  if (typeof at === "string" && Number.isFinite(Date.parse(at))) out.at = new Date(at).toISOString();
  if (typeof servedHost === "string" && /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(servedHost)) out.servedHost = servedHost;
  if (data.usage) {
    const { input, output, cacheRead, cacheWrite } = data.usage;
    if (![input, output, cacheRead, cacheWrite].every(figure)) return;
    out.usage = { input, output, cacheRead, cacheWrite };
  }
  if (data.providerIds) {
    const ids = Object.entries(data.providerIds).filter(([name, value]) =>
      /^(?:[a-z0-9]+[-_])*(?:request|call)[-_]id$/.test(name) && typeof value === "string" && /^[A-Za-z0-9_.:-]{1,200}$/.test(value));
    if (ids.length) out.providerIds = Object.fromEntries(ids);
  }
  return out;
}

// The last claim whose journal window starts at or before the request owns it.
// Empty attempts can share a boundary. Never infer ownership from the current epoch.
async function admission(tx: Tx, { runId, epoch, runner }: Owner, session: string | number, turn: number) {
  const kind = tx.dialect.jsonText(readableJson(tx.dialect, "record"), ["kind"]);
  const names = await tx.all<{ record: string }>(
    `SELECT record FROM pi_entries WHERE run_id = ? AND conversation_id = 1 AND ${kind} = ? ORDER BY id`, runId, KINDS.sessionKey);
  const sessions = names.map(row => JSON.parse(row.record).data);
  const key = typeof session === "string" ? session : sessions.find(data => data?.conversation === session)?.key;
  if (typeof key !== "string" || key === TOOL_SESSION || key === DECISION_SESSION) return;
  const conversation = sessions.find(data => data?.key === key)?.conversation;
  if (typeof session === "number" && conversation !== session) return;
  if (!Number.isSafeInteger(conversation) || conversation <= 1) return;
  const requests = await tx.all<{ id: number | string; record: string }>(
    `SELECT id, record FROM pi_entries WHERE run_id = ? AND conversation_id = ? AND ${kind} = ?`, runId, conversation, "runner.request");
  const matches = requests.filter(row => JSON.parse(row.record).data?.turn === turn);
  if (matches.length !== 1) return;
  const entry = Number(matches[0]!.id);
  const request = JSON.parse(matches[0]!.record).data;
  if (request.paid || request.plan || request.freeRequest || request.localRequest || typeof request.model !== "string" || request.model.startsWith("decision:")) return;
  const owner = await tx.get<{ runner: string; epoch: number | string }>(
    "SELECT runner, epoch FROM run_attempts WHERE run_id = ? AND journal_from <= ? ORDER BY epoch DESC LIMIT 1", runId, entry);
  return owner?.runner === runner && Number(owner.epoch) === epoch ? { key, entry } : undefined;
}

export function modelReports(db: StoreConnection, now: () => number): ModelReports {
  const forRun = async (runId: string): Promise<Row[]> => {
    const rows = await db.all<{ value: string }>(`SELECT value FROM settings WHERE ${forEitherName}`, ...ranges(runId));
    return rows.map(row => JSON.parse(row.value));
  };
  const keep = async (claim: Owner, session: string | number, given: ModelReport, log: (line: string) => void) => {
    const { runId } = claim;
    const reject = (reason: string) => {
      log(`model_report_${reason} run=${runId}`);
      return false as const;
    };
    const data = figures(given);
    if (!data) return reject("invalid");
    return db.transaction(async tx => {
      await tx.dialect.lockRow(tx, "runs", "id", runId, "update");
      if (!await tx.get("SELECT 1 FROM runs WHERE id = ? AND purged_at IS NULL", runId)) return reject("missing");
      const admitted = await admission(tx, claim, session, data.turn);
      if (!admitted) return reject("unadmitted");
      const [name, legacy] = reportKeysOf(runId, admitted.key, data.turn);
      await tx.run(`INSERT INTO settings (key, value, updated_at) SELECT ?, ?, ?
        WHERE NOT EXISTS (SELECT 1 FROM settings WHERE key = ?) ON CONFLICT (key) DO NOTHING`,
        name, JSON.stringify({ ...admitted, data }), now(), legacy);
    }, { full: true });
  };
  return {
    forRun,
    async refusedTurn(claim, conversation, given) {
      const turn = given as ModelReport & { cut?: boolean; stopped?: boolean; givenBack?: boolean; free?: boolean; billing?: string };
      if (!turn || turn.usd === null || turn.cut || turn.stopped || turn.givenBack || turn.free || turn.billing) return;
      if (turn.rule !== undefined && (typeof turn.rule !== "string" || !answered.test(turn.rule))) return;
      await keep(claim, conversation, turn, console.warn);
    },
    session(claim, key, log = console.warn, gone) {
      const { runId } = claim;
      return {
        refused: given => keep(claim, key, given, log),
        async pending() {
          const rows = (await forRun(runId)).filter(row => row.key === key);
          if (!rows.length) return [];
          // Compare the admission, not the later cut, with the last end. A follow-up keeps the session.
          const kind = db.dialect.jsonText(readableJson(db.dialect, "record"), ["kind"]);
          const end = await db.get<{ id: number | string }>(
            `SELECT id FROM pi_entries WHERE run_id = ? AND conversation_id = 1 AND ${kind} IN (?, ?) ORDER BY id DESC LIMIT 1`,
            runId, KINDS.end, KINDS.turnEnd);
          return rows.sort((a, b) => a.entry - b.entry).map(({ entry, data }) => ({ data, ended: entry < Number(end?.id ?? 0) }));
        },
        async remove(turn) {
          // Even discarding a duplicate or an ended turn's report needs a live claim.
          await db.transaction(async tx => {
            await tx.dialect.lockRow(tx, "runs", "id", runId, "update");
            if (gone?.aborted) return;
            const fence = claimFence(claim, storeNow(tx.dialect, now));
            await tx.run(`DELETE FROM settings WHERE key IN (?, ?) AND EXISTS
              (SELECT 1 FROM runs WHERE ${fence.where} AND runner = ?)`,
              ...reportKeysOf(runId, key, turn), ...fence.params, claim.runner);
          }, { full: true });
        },
        above: () => log(`model_report_above_cut run=${runId}`),
      };
    },
  };
}

export async function dropModelReports(tx: Pick<SqliteExecutor, "run">, runId: string) {
  await tx.run(`DELETE FROM settings WHERE ${forEitherName}`, ...ranges(runId));
}

/** Server open only. Read keys alone and recheck ownership under the same lock as keep. */
export async function sweepModelReports(db: StoreConnection) {
  try {
    const rows = await db.all<{ key: string }>("SELECT key FROM settings WHERE key > ? AND key < ?", prefix, "model-report/");
    const candidates = new Map<string, string[]>();
    for (const { key } of rows) {
      const id = reportRunId(key);
      if (id === undefined) continue;
      const keys = candidates.get(id);
      if (keys) keys.push(key);
      else candidates.set(id, [key]);
    }

    // Exclude live owners without taking their locks. Bound the number of SQL parameters per read.
    const ids = [...candidates.keys()];
    const batch = 500;
    for (let i = 0; i < ids.length; i += batch) {
      const page = ids.slice(i, i + batch);
      const live = await db.all<{ id: string }>(
        `SELECT id FROM runs WHERE purged_at IS NULL AND id IN (${page.map(() => "?").join(", ")})`, ...page);
      for (const { id } of live) candidates.delete(id);
    }

    for (const [id, keys] of candidates) {
      for (const key of keys) {
        await db.transaction(async tx => {
          await tx.dialect.lockRow(tx, "runs", "id", id, "update");
          await tx.run(`DELETE FROM settings WHERE key = ? AND NOT EXISTS
            (SELECT 1 FROM runs WHERE id = ? AND purged_at IS NULL)`, key, id);
        });
      }
    }
  } catch {
    // Leave cleanup for the next server open. Database errors may include report contents.
    console.warn("model_report_sweep_failed");
  }
}
