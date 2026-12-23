// What a deleted held computer leaves of its start's Idempotency-Key: one settings row under the key's origin (a hash of
// the workspace, the route and the key), written by the transaction that purges or removes its run. It holds the
// run's id, as the run's own tombstone does, and nothing else of it, and it is never written over: a key can start
// another run once its first is deleted and its kept answer is gone. A lookup by the key (computers-held.ts) reads it
// last and names the first run as deleted, so it answers neither "no computer was started under this key" nor a later
// run's id for that first start.

/** The label every run of a held computer carries (computers-held.ts, which sets it on each start). */
export const COMPUTER_LABEL = { key: "agentrun.mcp", value: "computer" } as const;

/** The settings key of the mark for the run origin `origin` (run_origins.key). */
export const heldKeyUsed = (origin: string): string => `held_key_used:${origin}`;

/** The reason a lookup's 404 gives for a key whose first run was deleted. */
export const RUN_DELETED = "run_deleted";
