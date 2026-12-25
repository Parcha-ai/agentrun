// What a run keeps of a model gateway's refusal (gateway-refusal.ts), under settings of its own, one key a run each: the
// mark that its starter, or the sender of the message its turn answers, asked for it; and the record its end's own commit
// writes (RunPatch.gatewayRefusal), bound to that end by its time: the refusal the end says, or null for an end that
// says none. An end with no record says nothing either way.
import type { SqliteExecutor } from "./sqlite/connection.js";

export const gatewayRefusalAskedKey = (runId: string): string => `gateway_refusal_asked:${runId}`;
export const gatewayRefusalKey = (runId: string): string => `gateway_refusal:${runId}`;

export interface GatewayRefusal {
  readonly owner: "key" | "team" | "other";
  readonly state: "over" | "blocked";
  /** The key's alias or the team's id, as the gateway names it. */
  readonly name: string | null;
  /** The budget the refusal states, in dollars; null when it states none that reads. */
  readonly max: number | null;
  /** RFC 3339 UTC, to the minute. */
  readonly at: string;
}

export const GATEWAY_REFUSAL_NAME_CHARS = 256;

/** `value` as a refusal of exactly its five fields, each in its bounds; undefined for anything else. */
export function gatewayRefusalFieldsOf(value: unknown): GatewayRefusal | undefined {
  if (value === null || typeof value !== "object" || Object.keys(value).sort().join() !== "at,max,name,owner,state") return undefined;
  const { owner, state, name, max, at } = value as GatewayRefusal;
  if (!["key", "team", "other"].includes(owner) || !["over", "blocked"].includes(state)) return undefined;
  if (name !== null && (typeof name !== "string" || name.length > GATEWAY_REFUSAL_NAME_CHARS)) return undefined;
  if (max !== null && !(typeof max === "number" && Number.isFinite(max) && max >= 0)) return undefined;
  if (typeof at !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\dZ$/.test(at)) return undefined;
  return { owner, state, name, max, at };
}

/** The mark of the turn a message opens, written in the write that opens it: set for a sender that asked, else gone. */
export async function markGatewayRefusalAsked(tx: Pick<SqliteExecutor, "run">, runId: string, asked: boolean, now: number): Promise<void> {
  if (!asked) await tx.run("DELETE FROM settings WHERE key = ?", gatewayRefusalAskedKey(runId));
  else await tx.run("INSERT INTO settings (key, value, connector_id, updated_at) VALUES (?, 'true', NULL, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, connector_id = excluded.connector_id, updated_at = excluded.updated_at", gatewayRefusalAskedKey(runId), now);
}

/** An end's record, written in the end's own transaction, for a run whose mark is set; nothing for any other run, or for
 *  a refusal that does not read (the process of a run is what says it). */
export async function keepGatewayRefusal(tx: Pick<SqliteExecutor, "run" | "get">, runId: string, endedAt: number | null, refusal: unknown, now: number): Promise<void> {
  const kept = refusal === null ? null : gatewayRefusalFieldsOf(refusal);
  if (kept === undefined || (await tx.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", gatewayRefusalAskedKey(runId)))?.value !== "true") return;
  await tx.run("INSERT INTO settings (key, value, connector_id, updated_at) VALUES (?, ?, NULL, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, connector_id = excluded.connector_id, updated_at = excluded.updated_at", gatewayRefusalKey(runId), JSON.stringify({ endedAt, refusal: kept }), now);
}
