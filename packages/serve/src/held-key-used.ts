// What a deleted held computer leaves of its start's Idempotency-Key: one settings row under the key's origin (a hash of
// the workspace, the route and the key), written by the transaction that purges or removes its run. It holds the
// run's id, as the run's own tombstone does, and nothing else of it. A replay-only read of the key finds
// it and says which run was deleted, so "no run was started under
// this key" stays true: a caller may act on that answer for a computer that ran and cost money.

/** The label every run of a held computer carries (computers-held.ts, which sets it on each start). */
export const COMPUTER_LABEL = { key: "agentrun.mcp", value: "computer" } as const;

/** The settings key of the mark for the run origin `origin` (run_origins.key). */
export const heldKeyUsed = (origin: string): string => `held_key_used:${origin}`;

/** The reason a replay-only read's 404 gives for a key whose run was deleted. */
export const RUN_DELETED = "run_deleted";
