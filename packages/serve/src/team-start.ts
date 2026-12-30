// The worker start identifiers shared by the store, runner and server.
import { createHash } from "node:crypto";

/** The label that says which run started a run. */
export const STARTED_BY = "started_by";

/** The label that holds a worker's name among its lead's. */
export const WORKER_LABEL = "worker";

/** `disabled.reason` of a start row whose worker was stopped: a run that comes up for it ends before its first turn. */
export const TEAM_STOPPED = "team_stopped";

/** The id of the row that starts worker `name` of run `lead`: one a name, so a second start of it makes no second run. */
export const startRowId = (lead: string, name: string): string => `trg_${createHash("sha256").update(`team\n${lead}\n${name}`).digest("hex").slice(0, 24)}`;
