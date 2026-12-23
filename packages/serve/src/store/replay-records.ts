// The answers a server keeps under an Idempotency-Key (idempotency.ts), as rows every server on the store shares: on
// Postgres the store holds them instead of the data root's .idempotency.json, so a retry sent to another server, or to a
// server started on an empty data root, replays the first answer, and two servers given the same key at once do the work
// once. The rows are the idempotency table's, which every published store already has, in scopes of their own:
//   replay                 one row per key's slot (its SHA-256): a pending row while its first request works, then its answer
//   replay.named.<name>    one row per slot whose answer names <name> (run:<id>, agent:<id>, trigger:<id>), so a delete
//                          finds the answers to forget by its key, never by reading each answer
//   replay.forgotten       one row per run or agent a delete forgot (<name>), kept as long as a key's answer is: an answer
//                          a request still at work keeps later, or an import, is never kept under a forgotten name
// A pending row's `at` is its owner's last renewal (its lease); an answer's is its first request's start, which its window
// counts from. Every write to a slot holds the slot's lock, and every write that keeps or forgets a name holds the name's,
// so two servers never interleave them. A transaction takes one slot's lock, then that slot's names' locks in order; a
// forget takes its name's lock alone and deletes an answer only while its row is still the one it read. So no two
// transactions wait on each other's locks. SQLite's one writer holds every lock for free.
import { randomUUID } from "node:crypto";
import { storeNow } from "./fence.js";
import type { StoreConnection, Tx } from "./sqlite/connection.js";

/** The scope of the rows a key's slot holds: its pending row, then its answer. */
export const REPLAY_SCOPE = "replay";
const FORGOTTEN_SCOPE = "replay.forgotten";
const NAMED_PREFIX = "replay.named.";

/** An answer as a replay sends it again. */
export interface ReplayAnswer {
  readonly status: number;
  readonly body: unknown;
  readonly headers: Readonly<Record<string, string>>;
}

/** What a key's slot holds: its first request at work (pending, under its owner's lease), or that request's answer.
 *  `first`: when the first of the requests that took the slot for this same body started, each after the last one's server
 *  went down; absent on the first of them. */
export type ReplayRecord =
  | { readonly state: "pending"; readonly path: string; readonly fingerprint: string; readonly owner: string; readonly started: number; readonly first?: number }
  | { readonly state: "answered"; readonly path: string; readonly fingerprint: string; readonly answer: ReplayAnswer; readonly names: readonly string[]; readonly at: number };

/** A take's outcome: the slot is this request's to work under (`owner`, from `started`; `first`, when the first request
 *  that may have done part of the work started), or another request's record. */
export type ReplayTake =
  | { readonly taken: true; readonly owner: string; readonly started: number; readonly first: number }
  | { readonly taken: false; readonly record: ReplayRecord };

/** How long an answer replays (from its request's start) and how long a pending row outlives its owner's last renewal. */
export interface ReplayWindow {
  readonly ttlMs: number;
  readonly leaseMs: number;
}

/** A kept answer from the data root's file, as an import writes it. */
export interface ReplayImport {
  readonly slot: string;
  readonly path: string;
  readonly fingerprint: string;
  readonly at: number;
  readonly answer: ReplayAnswer;
  readonly names: readonly string[];
}

/** Why an answer was not kept: its slot was taken over by another request (its lease ran out), or it names a run, an
 *  agent or a trigger a delete forgot while it worked. */
export type ReplayKept = "kept" | "lost" | "forgotten";

type Row = { response: string; at: number | string };

const parse = (row: Row): ReplayRecord | undefined => {
  const value = JSON.parse(row.response) as Record<string, unknown> | null;
  if (value?.state === "pending") return value as unknown as ReplayRecord;
  if (value?.state === "answered") return { ...(value as unknown as ReplayRecord), at: Number(row.at) } as ReplayRecord;
  return undefined;
};

/** Whether `record`, its row stamped `at`, still holds its slot at `now`: an answer within its window, a pending row within
 *  its owner's lease. */
const live = (record: ReplayRecord | undefined, at: number, now: number, window: ReplayWindow): record is ReplayRecord =>
  record !== undefined && (record.state === "answered" ? now - at <= window.ttlMs : now - at <= window.leaseMs);

export function replayRecords(db: StoreConnection, now: () => number) {
  const d = db.dialect;
  /** The store's clock as a number, read in `tx`: the database's on Postgres, so every server judges a lease alike. */
  const clockIn = async (tx: Pick<Tx, "get">): Promise<number> => {
    const clock = storeNow(d, now);
    return Number((await tx.get<{ now: number | string }>(`SELECT ${clock.sql} AS now`, ...clock.params))!.now);
  };
  const rowOf = (tx: Pick<Tx, "get">, slot: string) => tx.get<Row>("SELECT response, at FROM idempotency WHERE scope = ? AND key = ?", REPLAY_SCOPE, slot);
  const lockSlot = (tx: Tx, slot: string) => d.lockKey(tx, `replay|${slot}`);
  const lockNames = async (tx: Tx, names: readonly string[]) => {
    for (const name of [...new Set(names)].sort()) await d.lockKey(tx, `replay.name|${name}`);
  };
  /** Whether a delete forgot any of `names` within the window, read under their locks. */
  const forgottenIn = async (tx: Tx, names: readonly string[], at: number, window: ReplayWindow): Promise<boolean> => {
    if (!names.length) return false;
    const row = await tx.get(`SELECT 1 AS hit FROM idempotency WHERE scope = ? AND key IN (${names.map(() => "?").join(", ")}) AND at >= ?`, FORGOTTEN_SCOPE, ...names, at - window.ttlMs);
    return row !== undefined;
  };
  const putNames = async (tx: Tx, slot: string, names: readonly string[], at: number) => {
    for (const name of new Set(names)) {
      await tx.run("INSERT INTO idempotency (scope, key, response, at) VALUES (?, ?, '{}', ?) ON CONFLICT (scope, key) DO UPDATE SET at = excluded.at", `${NAMED_PREFIX}${name}`, slot, at);
    }
  };

  return {
    /** What `slot` holds now: its answer within the window, or its pending row within its owner's lease; else nothing. */
    async read(slot: string, window: ReplayWindow): Promise<ReplayRecord | undefined> {
      const [row, at] = await Promise.all([rowOf(db, slot), clockIn(db)]);
      const record = row && parse(row);
      return row && live(record, Number(row.at), at, window) ? record : undefined;
    },

    /** Takes `slot` for a request to work under, as a pending row of its own: when the slot holds nothing, an answer past
     *  its window, or a pending row whose owner's lease ran out (a server that went down mid-request). Else answers the
     *  record that holds it, for the caller to replay, refuse as in progress, or refuse as another body. */
    async take(slot: string, ask: { readonly path: string; readonly fingerprint: string }, window: ReplayWindow): Promise<ReplayTake> {
      return db.transaction(async (tx) => {
        await lockSlot(tx, slot);
        const at = await clockIn(tx);
        const row = await rowOf(tx, slot);
        const record = row && parse(row);
        if (row && live(record, Number(row.at), at, window)) return { taken: false as const, record };
        const owner = randomUUID();
        // Taken from a server that went down at the same work: when that began goes on, so what it made is found again.
        const before = record?.state === "pending" && record.fingerprint === ask.fingerprint ? record.first ?? record.started : at;
        const first = at - before <= window.ttlMs ? before : at;
        const response = JSON.stringify({ state: "pending", path: ask.path, fingerprint: ask.fingerprint, owner, started: at, ...(first === at ? {} : { first }) });
        if (row) await tx.run("UPDATE idempotency SET response = ?, at = ? WHERE scope = ? AND key = ?", response, at, REPLAY_SCOPE, slot);
        else await tx.run("INSERT INTO idempotency (scope, key, response, at) VALUES (?, ?, ?, ?)", REPLAY_SCOPE, slot, response, at);
        return { taken: true as const, owner, started: at, first };
      });
    },

    /** Renews the lease of `owner`'s pending row; false when the row is no longer its own. */
    async renew(slot: string, owner: string): Promise<boolean> {
      return db.transaction(async (tx) => {
        await lockSlot(tx, slot);
        const row = await rowOf(tx, slot);
        const record = row && parse(row);
        if (record?.state !== "pending" || record.owner !== owner) return false;
        await tx.run("UPDATE idempotency SET at = ? WHERE scope = ? AND key = ?", await clockIn(tx), REPLAY_SCOPE, slot);
        return true;
      });
    },

    /** Gives `slot` back after its work failed: `owner`'s pending row removed, so the next request under the key works. */
    async release(slot: string, owner: string): Promise<void> {
      await db.transaction(async (tx) => {
        await lockSlot(tx, slot);
        const row = await rowOf(tx, slot);
        const record = row && parse(row);
        if (record?.state === "pending" && record.owner === owner) await tx.run("DELETE FROM idempotency WHERE scope = ? AND key = ?", REPLAY_SCOPE, slot);
      });
    },

    /** Keeps `answer` in `owner`'s pending row, from the request's start (or `since`, an answer's own earlier start that a
     *  retry saves late, so its window ends when it would have), with a row per name it names; in one transaction that
     *  holds the slot's lock and its names' locks. "forgotten" (the pending row removed, nothing kept) when a delete
     *  forgot one of the names while the request worked; "lost" when the row is no longer this owner's. */
    async answer(slot: string, owner: string, kept: { readonly answer: ReplayAnswer; readonly names: readonly string[] }, window: ReplayWindow, since?: number): Promise<ReplayKept> {
      return db.transaction(async (tx) => {
        await lockSlot(tx, slot);
        await lockNames(tx, kept.names);
        const row = await rowOf(tx, slot);
        const record = row && parse(row);
        if (record?.state !== "pending" || record.owner !== owner) return "lost";
        if (await forgottenIn(tx, kept.names, await clockIn(tx), window)) {
          await tx.run("DELETE FROM idempotency WHERE scope = ? AND key = ?", REPLAY_SCOPE, slot);
          return "forgotten";
        }
        const response = JSON.stringify({ state: "answered", path: record.path, fingerprint: record.fingerprint, answer: kept.answer, names: kept.names });
        const at = since ?? record.started;
        await tx.run("UPDATE idempotency SET response = ?, at = ? WHERE scope = ? AND key = ?", response, at, REPLAY_SCOPE, slot);
        await putNames(tx, slot, kept.names, at);
        return "kept";
      });
    },

    /** Forgets every answer that names `name` (run:<id> or agent:<id>) and notes the name forgotten for the window, in one
     *  transaction under the name's lock: an answer kept after it, by a request still at work or by an import, is not. */
    async forget(name: string): Promise<number> {
      return db.transaction(async (tx) => {
        await lockNames(tx, [name]);
        const at = await clockIn(tx);
        await tx.run("INSERT INTO idempotency (scope, key, response, at) VALUES (?, ?, '{}', ?) ON CONFLICT (scope, key) DO UPDATE SET at = excluded.at", FORGOTTEN_SCOPE, name, at);
        // A slot's answer past its window can be followed by another under the same key: only an answer that names it goes.
        const rows = await tx.all<Row & { key: string }>("SELECT r.key AS key, r.response AS response, r.at AS at FROM idempotency n JOIN idempotency r ON r.scope = ? AND r.key = n.key WHERE n.scope = ?", REPLAY_SCOPE, `${NAMED_PREFIX}${name}`);
        let gone = 0;
        for (const found of rows) {
          let row: (Row & { key: string }) | undefined = found;
          // Only while the row is still the answer read: a request that took the slot since (its answer past its window) or
          // a masking rewrite changed it, and the row is read again. A rewrite in flight holds the row; the delete waits
          // for it, then finds it changed.
          while (row) {
            const record = parse(row);
            if (record?.state !== "answered" || !record.names.includes(name)) break;
            const deleted = await tx.runCounted("DELETE FROM idempotency WHERE scope = ? AND key = ? AND response = ?", REPLAY_SCOPE, row.key, row.response);
            if (deleted) {
              gone += deleted;
              break;
            }
            const current = await rowOf(tx, row.key);
            row = current && { ...current, key: row.key };
          }
        }
        await tx.run("DELETE FROM idempotency WHERE scope = ?", `${NAMED_PREFIX}${name}`);
        return gone;
      });
    },

    /** Forgets every answer that names a run or an agent the store has purged, as forget does: what a build that keeps its
     *  answers only in its data root's file leaves after a rollback, having forgotten its file's copy alone. At the start. */
    async forgetPurged(): Promise<number> {
      const purged = (kind: string, table: string) => {
        const prefix = `${NAMED_PREFIX}${kind}:`;
        return db.all<{ scope: string }>(
          `SELECT DISTINCT n.scope AS scope FROM idempotency n JOIN ${table} t ON t.id = substr(n.scope, ${prefix.length + 1}) WHERE n.scope >= ? AND n.scope < ? AND t.purged_at IS NOT NULL`,
          prefix, `${NAMED_PREFIX}${kind};`,
        );
      };
      let gone = 0;
      for (const { scope } of [...(await purged("run", "runs")), ...(await purged("agent", "agents"))]) gone += await this.forget(scope.slice(NAMED_PREFIX.length));
      return gone;
    },

    /** The answers within the window that name `name`, with their slots. */
    async named(name: string, window: ReplayWindow): Promise<{ slot: string; record: Extract<ReplayRecord, { state: "answered" }> }[]> {
      const [rows, at] = await Promise.all([
        db.all<Row & { key: string }>(`SELECT r.key AS key, r.response AS response, r.at AS at FROM idempotency n JOIN idempotency r ON r.scope = ? AND r.key = n.key WHERE n.scope = ?`, REPLAY_SCOPE, `${NAMED_PREFIX}${name}`),
        clockIn(db),
      ]);
      const found: { slot: string; record: Extract<ReplayRecord, { state: "answered" }> }[] = [];
      for (const row of rows) {
        const record = parse(row);
        if (record?.state === "answered" && record.names.includes(name) && live(record, Number(row.at), at, window)) found.push({ slot: row.key, record });
      }
      return found;
    },

    /** The ids that answers name under `kind` (trigger, say), each once. */
    async namesOf(kind: string): Promise<string[]> {
      const scopes = await db.all<{ scope: string }>("SELECT DISTINCT scope FROM idempotency WHERE scope >= ? AND scope < ?", `${NAMED_PREFIX}${kind}:`, `${NAMED_PREFIX}${kind};`);
      return scopes.map(({ scope }) => scope.slice(`${NAMED_PREFIX}${kind}:`.length));
    },

    /** Rewrites the answer `slot` keeps as `change` makes it from the answer as it is now, read under the slot's lock (a
     *  trigger's sealed fields masked), its window unchanged: true when it changed one. `change` answers undefined to
     *  leave it. */
    async rewrite(slot: string, change: (answer: ReplayAnswer) => ReplayAnswer | undefined): Promise<boolean> {
      return db.transaction(async (tx) => {
        await lockSlot(tx, slot);
        const row = await rowOf(tx, slot);
        const record = row && parse(row);
        if (record?.state !== "answered") return false;
        const answer = change(record.answer);
        if (answer === undefined) return false;
        await tx.run("UPDATE idempotency SET response = ? WHERE scope = ? AND key = ?", JSON.stringify({ ...record, at: undefined, answer }), REPLAY_SCOPE, slot);
        return true;
      });
    },

    /** Writes the file's kept answers that are still within the window, each where its slot holds nothing live (a live
     *  answer or a request at work wins; an answer past its window, or a pending row whose owner's lease ran out, gives way
     *  to the file's answer, the receipt of work that was done) and none of its names was forgotten. Each entry is its own
     *  transaction, so an import cut short keeps what it wrote and a second one writes the rest; one that runs again
     *  writes nothing twice. */
    async import(entries: readonly ReplayImport[], window: ReplayWindow): Promise<{ imported: number; skipped: number }> {
      let imported = 0;
      for (const entry of entries) {
        const wrote = await db.transaction(async (tx) => {
          await lockSlot(tx, entry.slot);
          await lockNames(tx, entry.names);
          const at = await clockIn(tx);
          if (at - entry.at > window.ttlMs || (await forgottenIn(tx, entry.names, at, window))) return false;
          const row = await rowOf(tx, entry.slot);
          if (row && live(parse(row), Number(row.at), at, window)) return false;
          const response = JSON.stringify({ state: "answered", path: entry.path, fingerprint: entry.fingerprint, answer: entry.answer, names: entry.names });
          if (row) await tx.run("UPDATE idempotency SET response = ?, at = ? WHERE scope = ? AND key = ?", response, entry.at, REPLAY_SCOPE, entry.slot);
          else await tx.run("INSERT INTO idempotency (scope, key, response, at) VALUES (?, ?, ?, ?)", REPLAY_SCOPE, entry.slot, response, entry.at);
          await putNames(tx, entry.slot, entry.names, entry.at);
          return true;
        });
        if (wrote) imported++;
      }
      return { imported, skipped: entries.length - imported };
    },

    /** Removes the rows past the window: answers, pending rows whose owner went down long ago, names and forgotten names. */
    async sweep(window: ReplayWindow): Promise<number> {
      return db.transaction(async (tx) => {
        const before = (await clockIn(tx)) - window.ttlMs;
        return tx.runCounted("DELETE FROM idempotency WHERE (scope = ? OR scope = ? OR (scope >= ? AND scope < ?)) AND at < ?", REPLAY_SCOPE, FORGOTTEN_SCOPE, NAMED_PREFIX, "replay.named/", before);
      });
    },
  };
}

/** The store's replay rows (replayRecords). */
export type ReplayRecords = ReturnType<typeof replayRecords>;
