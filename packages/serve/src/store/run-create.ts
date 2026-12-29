// The four run inserts use the caller's transaction. Its locks, admission checks
// and time are already in hand. A queued wake belongs to the caller after commit.
import { isFinalRunState, type FinalRunState } from "./run-states.js";
import type { ImportRunInput, RunLaunchInput, RunRow } from "./store.js";
import type { Tx } from "./sqlite/connection.js";
import { launchDiskOf, writeLaunch } from "./sqlite/run-launch.js";
import { recordLedger, RUN_COLUMNS, runOf, type RunRecord } from "./sqlite/run-patch.js";

type Keys = { id: string; agentId: string; revisionId: string };
type Labelled = Keys & { labelled: string | null } & (
  | { kind: "create"; launch?: RunLaunchInput; startedAt?: number }
  | { kind: "inline"; launch: RunLaunchInput }
);
type Fired = { kind: "fire"; run: Keys; launch?: RunLaunchInput; afterLaunch: () => Promise<void> };
type Imported = {
  kind: "import";
  run: ImportRunInput;
  state: FinalRunState;
  applyTranscript: (insertedHere: number | "this-transaction") => Promise<void>;
};
type RunCreation = Labelled | Fired | Imported;

// create and createInline still have writes to make before reading the returned
// row. They share an INSERT but write the workspace and fetch group in opposite orders.
export function createRunIn(tx: Tx, at: number, input: Labelled): Promise<RunRecord>;
export function createRunIn(tx: Tx, at: number, input: Fired | Imported): Promise<RunRow>;
export async function createRunIn(tx: Tx, at: number, input: RunCreation): Promise<RunRecord | RunRow> {
  if (input.kind === "fire") {
    const { run, launch } = input;
    const row = await tx.get<RunRecord>(
      `INSERT INTO runs (id, agent_id, revision_id, state, epoch, disk, started_at) VALUES (?, ?, ?, 'queued', 0, ?, ?) RETURNING ${RUN_COLUMNS}`,
      run.id, run.agentId, run.revisionId, launchDiskOf(launch), at,
    );
    if (launch) await writeLaunch(tx, run.id, launch, at);
    await input.afterLaunch();
    return runOf(row!);
  }

  if (input.kind === "import") {
    const { run, state } = input;
    const row = await tx.get<RunRecord & { inserted_rowid: number | null }>(
      `INSERT INTO runs (id, agent_id, revision_id, state, epoch, cost_usd, metrics, summary, outcome, imported_from, disk, started_at, ended_at)
          VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${tx.dialect.insertedRow} AS inserted_rowid, ${RUN_COLUMNS}`,
      run.id, run.agentId, run.revisionId, state, run.costUsd ?? null,
      run.metrics === undefined || run.metrics === null ? null : JSON.stringify(run.metrics), run.summary ?? null,
      run.outcome ?? null, JSON.stringify(run.importedFrom), launchDiskOf(run.launch), run.startedAt, run.endedAt ?? at,
    );
    await writeLaunch(tx, run.id, run.launch, at);
    await input.applyTranscript(row!.inserted_rowid ?? "this-transaction");
    const imported = runOf(row!);
    if (isFinalRunState(imported.state)) await recordLedger(tx, imported, at);
    return imported;
  }

  const row = await tx.get<RunRecord>(
    `INSERT INTO runs (id, agent_id, revision_id, state, epoch, labels, disk, started_at) VALUES (?, ?, ?, 'queued', 0, ?, ?, ?) RETURNING ${RUN_COLUMNS}`,
    input.id, input.agentId, input.revisionId, input.labelled, launchDiskOf(input.launch), input.kind === "create" ? input.startedAt ?? at : at,
  );
  return row!;
}
