import { cleanText } from "./dialect.js";
import type { ChannelAttemptRow, ChannelOutcome, ChannelPost, ChannelPostRow, Channels } from "./store.js";
import type { SqliteExecutor, StoreConnection } from "./sqlite/connection.js";

/** A channel post's columns, as channelPostOf reads them. */
const CHANNEL_POST_COLUMNS = "id, channel, run_id, moment, body, attempts, next_at, state, reason, claimed_until, claim, created_at";
type ChannelPostRecord = { id: string; channel: string; run_id: string | null; moment: string; body: string; attempts: number; next_at: number; state: ChannelPostRow["state"]; reason: string | null; claimed_until: number | null; claim: string | null; created_at: number };
const channelPostOf = (row: ChannelPostRecord): ChannelPostRow => ({
  id: row.id, channel: row.channel, runId: row.run_id, moment: row.moment, body: row.body, attempts: Number(row.attempts), nextAt: Number(row.next_at), state: row.state, reason: row.reason,
  claimedUntil: row.claimed_until === null ? null : Number(row.claimed_until), claim: row.claim, createdAt: Number(row.created_at),
});
const CHANNEL_ATTEMPT_COLUMNS = "try_id, post_id, moment, at, status_code, latency_ms, error, retry_at, redelivery";
type ChannelAttemptRecord = { try_id: string; post_id: string; moment: string; at: number; status_code: number | null; latency_ms: number; error: string | null; retry_at: number | null; redelivery: number };
const channelAttemptOf = (row: ChannelAttemptRecord): ChannelAttemptRow => ({
  tryId: row.try_id, postId: row.post_id, moment: row.moment, at: Number(row.at), statusCode: row.status_code === null ? null : Number(row.status_code), latencyMs: Number(row.latency_ms), error: row.error,
  retryAt: row.retry_at === null ? null : Number(row.retry_at), redelivery: Number(row.redelivery) === 1,
});
type ChannelToldRecord = { run_id: string; marker: string; at: number };

type SettlementRecord = Pick<ChannelPostRecord, "channel" | "state" | "claim" | "claimed_until" | "attempts" | "next_at" | "reason">;

const storedText = (text?: string | null): string | null => text == null ? null : cleanText(text);

function settledAs(post: SettlementRecord, to: ChannelOutcome): boolean {
  return post.state === to.state && post.claimed_until === null && post.reason === storedText(to.reason) &&
    (to.attempts === undefined || Number(post.attempts) === to.attempts) &&
    (to.nextAt === undefined || Number(post.next_at) === to.nextAt);
}

function isSettlementState(state: ChannelPostRow["state"]): state is ChannelOutcome["state"] {
  return state === "queued" || state === "sent" || state === "dropped";
}

function sameAttempt(kept: ChannelAttemptRow, attempt: ChannelAttemptRow): boolean {
  return kept.postId === cleanText(attempt.postId) && kept.moment === cleanText(attempt.moment) && kept.at === attempt.at &&
    kept.statusCode === attempt.statusCode && kept.latencyMs === attempt.latencyMs && kept.error === storedText(attempt.error) &&
    kept.retryAt === attempt.retryAt && kept.redelivery === attempt.redelivery;
}

/** Stage a post in the caller's fenced run transaction. */
export async function enqueueChannelPostForRun(tx: Pick<SqliteExecutor, "run">, runId: string, post: ChannelPost, now: number): Promise<void> {
  await tx.run(
    "INSERT INTO channel_posts (id, channel, conversation, run_id, wait, moment, body, next_at, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)",
    post.id, post.channel, post.conversation ?? null, runId, post.wait ?? null, post.moment, JSON.stringify(post.body ?? null), post.nextAt ?? now, now,
  );
}

export async function recordChannelTold(tx: Pick<SqliteExecutor, "run">, channel: string, runId: string, marker: string, at: number): Promise<void> {
  await tx.run("INSERT INTO channel_told (channel, run_id, marker, at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING", channel, runId, marker, at);
}

/** The channel outbox on the shared SQLite and Postgres store connection. */
export function channelsOver(db: StoreConnection, now: () => number): Channels {
  return {
    post: async (post, told) =>
      db.transaction(async (tx) => {
        const added = await tx.runCounted(
          "INSERT INTO channel_posts (id, channel, run_id, moment, body, next_at, state, created_at) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?) ON CONFLICT (id) DO NOTHING",
          post.id, post.channel, post.runId ?? null, post.moment, post.body, post.nextAt, now(),
        );
        if (told) {
          if (told.replacing !== undefined) await tx.run("DELETE FROM channel_told WHERE channel = ? AND run_id = ? AND substr(marker, 1, length(?)) = ?", post.channel, told.runId, told.replacing, told.replacing);
          await recordChannelTold(tx, post.channel, told.runId, told.marker, now());
        }
        return added > 0;
      }),
    get: async (id) => {
      const row = await db.get<ChannelPostRecord>(`SELECT ${CHANNEL_POST_COLUMNS} FROM channel_posts WHERE id = ?`, id);
      return row === undefined ? undefined : channelPostOf(row);
    },
    queued: async (channel) =>
      (await db.all<ChannelPostRecord>(`SELECT ${CHANNEL_POST_COLUMNS} FROM channel_posts WHERE channel = ? AND state IN ('queued', 'sending') ORDER BY created_at, id`, channel)).map(channelPostOf),
    // The claim and its read of the post in one transaction: the post as this claim took it (its count of tries).
    claim: async (id, at, leaseMs, token) =>
      db.transaction(async (tx) => {
        const took = await tx.runCounted(
          "UPDATE channel_posts SET state = 'sending', claimed_until = ?, claim = ? WHERE id = ? AND ((state = 'queued' AND next_at <= ?) OR (state = 'sending' AND claimed_until < ?))",
          at + leaseMs, token, id, at, at,
        );
        if (!took) return undefined;
        const row = await tx.get<ChannelPostRecord>(`SELECT ${CHANNEL_POST_COLUMNS} FROM channel_posts WHERE id = ? AND claim = ?`, id, token);
        return row === undefined ? undefined : channelPostOf(row);
      }),
    release: async (channel, tokens) =>
      tokens.length === 0 ? 0 : db.transaction((tx) => tx.runCounted(`UPDATE channel_posts SET state = 'queued', claimed_until = NULL, claim = NULL WHERE channel = ? AND state = 'sending' AND claim IN (${tokens.map(() => "?").join(", ")})`, channel, ...tokens)),
    settle: async (id, to, attempt, { kept = 50, sending = [], claim } = {}) =>
      db.transaction(async (tx) => {
        if (to && !isSettlementState(to.state)) return false;
        // SQLite already holds its writer lock. On Postgres wait for a concurrent claim, settle or drop of this post,
        // then check the new owner and its receipt with the row locked until the audit and state commit together.
        const post = await tx.get<SettlementRecord>(
          `SELECT channel, state, claim, claimed_until, attempts, next_at, reason FROM channel_posts WHERE id = ?${tx.dialect.claimOneLock}`, id,
        );
        if (!post) return false;
        const owns = claim !== undefined && post.claim === cleanText(claim);
        if (owns && attempt && (cleanText(attempt.tryId) !== post.claim || cleanText(attempt.postId) !== cleanText(id))) return false;
        if (owns && post.state !== "sending") {
          if (!to || !settledAs(post, to)) return false;
          const receipt = await tx.get<ChannelAttemptRecord>(
            `SELECT ${CHANNEL_ATTEMPT_COLUMNS} FROM channel_attempts WHERE try_id = ? AND channel = ?`, claim, post.channel,
          );
          // The bounded log may have pruned the attempt. The token and the kept outcome still acknowledge that write.
          return receipt === undefined || (attempt !== undefined && sameAttempt(channelAttemptOf(receipt), attempt));
        }
        const written = to && (claim === undefined || (owns && post.claimed_until !== null))
          ? await tx.runCounted(
            "UPDATE channel_posts SET state = ?, attempts = COALESCE(?, attempts), next_at = COALESCE(?, next_at), reason = ?, claimed_until = NULL, claim = ? WHERE id = ?",
            to.state, to.attempts ?? null, to.nextAt ?? null, to.reason ?? null, claim ?? null, id,
          )
          : 0;
        if (!attempt) return written > 0;
        // The try is logged whether or not its state was written (it was made); a retry_at only when its next try was set.
        await tx.run(
          "INSERT INTO channel_attempts (try_id, channel, post_id, moment, at, status_code, latency_ms, error, retry_at, redelivery) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (try_id) DO NOTHING",
          attempt.tryId, post.channel, attempt.postId, attempt.moment, attempt.at, attempt.statusCode, attempt.latencyMs, attempt.error, written > 0 ? attempt.retryAt : null, attempt.redelivery ? 1 : 0,
        );
        await tx.run("DELETE FROM channel_attempts WHERE channel = ? AND seq NOT IN (SELECT seq FROM channel_attempts WHERE channel = ? ORDER BY seq DESC LIMIT ?)", post.channel, post.channel, kept);
        const sent = await tx.all<{ id: string }>("SELECT id FROM channel_posts WHERE channel = ? AND state IN ('sent', 'dropped') AND id NOT IN (SELECT post_id FROM channel_attempts WHERE channel = ?)", post.channel, post.channel);
        for (const { id: gone } of sent) if (!sending.includes(gone)) await tx.run("DELETE FROM channel_posts WHERE id = ?", gone);
        return written > 0;
      }),
    dropAll: async (channel, reason) =>
      db.transaction((tx) => tx.runCounted("UPDATE channel_posts SET state = 'dropped', reason = ?, claimed_until = NULL, claim = NULL WHERE channel = ? AND state IN ('queued', 'sending')", reason, channel)),
    attempts: async (channel, limit) =>
      (await db.all<ChannelAttemptRecord>(`SELECT ${CHANNEL_ATTEMPT_COLUMNS} FROM channel_attempts WHERE channel = ? ORDER BY seq DESC LIMIT ?`, channel, limit)).map(channelAttemptOf),
    told: async (channel, runId) =>
      (runId === undefined
        ? await db.all<ChannelToldRecord>("SELECT run_id, marker, at FROM channel_told WHERE channel = ? ORDER BY run_id, at, marker", channel)
        : await db.all<ChannelToldRecord>("SELECT run_id, marker, at FROM channel_told WHERE channel = ? AND run_id = ? ORDER BY at, marker", channel, runId)
      ).map((row) => ({ runId: row.run_id, marker: row.marker, at: Number(row.at) })),
    forget: async (channel, rows) => {
      if (!rows.length) return;
      await db.write(rows.map((row) => ({ sql: "DELETE FROM channel_told WHERE channel = ? AND run_id = ? AND marker = ?", params: [channel, row.runId, row.marker] })));
    },
  };
}
