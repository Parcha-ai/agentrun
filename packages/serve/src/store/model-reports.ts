import { createHash } from "node:crypto";
import type { ModelPortOptions, ModelReport } from "@parcha/agentrun-kernel";
import { DECISION_SESSION, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { KINDS } from "../runner/journal-kinds.js";
import { claimFence, storeNow } from "./fence.js";
import type { Claim } from "./store.js";
import type { SqliteExecutor, StoreConnection, Tx } from "./sqlite/connection.js";
import { readableJson } from "./sqlite/run-launch.js";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
function range(runId: string) {
  const prefix = "model-report." + hash(runId) + ".";
  return [prefix, prefix + "g"] as const;
}
const keyOf = (runId: string, key: string, turn: number) => range(runId)[0] + hash(JSON.stringify([key, turn]));
type Row = { key: string; entry: number; data: ModelReport };
type Owner = Pick<Claim, "runId" | "epoch" | "runner">;
export interface ModelReports {
  forRun(runId: string): Promise<Row[]>;
  session(claim: Owner, key: string, log?: (line: string) => void, gone?: AbortSignal): NonNullable<ModelPortOptions["modelReports"]>;
}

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
  if (typeof rule === "string" && /^answered(?::(?:filtered|error))?(?::over_hold)?$/.test(rule)) out.rule = rule;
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
async function admission(tx: Tx, { runId, epoch, runner }: Owner, key: string, turn: number) {
  const kind = tx.dialect.jsonText(readableJson(tx.dialect, "record"), ["kind"]);
  const names = await tx.all<{ record: string }>(
    `SELECT record FROM pi_entries WHERE run_id = ? AND conversation_id = 1 AND ${kind} = ? ORDER BY id`, runId, KINDS.sessionKey);
  const conversation = names.map(row => JSON.parse(row.record).data).find(data => data?.key === key)?.conversation;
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
  return owner?.runner === runner && Number(owner.epoch) === epoch ? entry : undefined;
}

export function modelReports(db: StoreConnection, now: () => number): ModelReports {
  const forRun = async (runId: string): Promise<Row[]> => {
    const rows = await db.all<{ value: string }>("SELECT value FROM settings WHERE key > ? AND key < ?", ...range(runId));
    return rows.map(row => JSON.parse(row.value));
  };
  return {
    forRun,
    session(claim, key, log = console.warn, gone) {
      const { runId } = claim;
      const warn = (reason: string) => log(`model_report_${reason} run=${runId}`);
      const reject = (reason: string) => {
        warn(reason);
        return false as const;
      };
      return {
        async refused(given) {
          const data = figures(given);
          if (!data) return reject("invalid");
          if (key === TOOL_SESSION || key === DECISION_SESSION) return reject("unadmitted");
          return db.transaction(async tx => {
            await tx.dialect.lockRow(tx, "runs", "id", runId, "update");
            if (!await tx.get("SELECT 1 FROM runs WHERE id = ? AND purged_at IS NULL", runId)) return reject("missing");
            const entry = await admission(tx, claim, key, data.turn);
            if (!entry) return reject("unadmitted");
            await tx.run("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO NOTHING",
              keyOf(runId, key, data.turn), JSON.stringify({ key, entry, data }), now());
          }, { full: true });
        },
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
            await tx.run(`DELETE FROM settings WHERE key = ? AND EXISTS
              (SELECT 1 FROM runs WHERE ${fence.where} AND runner = ?)`,
              keyOf(runId, key, turn), ...fence.params, claim.runner);
          }, { full: true });
        },
        above: () => warn("above_cut"),
      };
    },
  };
}

export async function dropModelReports(tx: Pick<SqliteExecutor, "run">, runId: string) {
  await tx.run("DELETE FROM settings WHERE key > ? AND key < ?", ...range(runId));
}
