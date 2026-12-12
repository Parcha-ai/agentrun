import type { IncomingMessage, ServerResponse } from "node:http";
import type { RunOrigin } from "../agent-rows.js";
import type { RunMoment, State, Status } from "../run-view.js";
import { archiveRun, pause as pauseRunOverStore, resume as resumeRunOverStore, type RunsStore, stop as stopRunOverStore } from "../runs-over-store.js";
import type { Json } from "../validate.js";

type Answer = { status: number; body: unknown; headers?: Record<string, string> };

interface RunCommandDeps {
  readonly store: RunsStore;
  needRun(id: string): Promise<RunMoment>;
  runStatusState(id: string): Promise<{ status: Status; state: State }>;
  readView(req: IncomingMessage, id: string): Promise<Record<string, unknown> | undefined>;
  idempotent(req: IncomingMessage, path: string, body: Json, work: (origin?: RunOrigin) => Promise<Answer>): Promise<Answer>;
  send(res: ServerResponse, status: number, body: unknown, headers?: Record<string, string>): void;
}

export function runCommandRoutes({ store, needRun, runStatusState, readView, idempotent, send }: RunCommandDeps) {
  async function stop(res: ServerResponse, id: string) {
    const run = await needRun(id);
    const stopped = await stopRunOverStore(store, run);
    const { status, state } = await runStatusState(run.id);
    return send(res, 200, { run_id: run.id, stopped, status, state });
  }

  async function pauseOrResume(req: IncomingMessage, res: ServerResponse, id: string, operation: "pauseRun" | "resumeRun") {
    // A workflow run's pause or resume is a command its runner reads and applies (runs-over-store.pauseOrResume): an
    // agentic run has none (501, its turn is stopped instead), an ended or cancelling one takes none (409). The route
    // adds the run's status from its view.
    // Under an Idempotency-Key a retry answers as the first did and writes no second command: a resume retried after a
    // newer pause would otherwise undo that pause, and a pause retried after a newer resume would undo that resume. The
    // routes take no body, so the key's fingerprint is its path alone.
    const run = await needRun(id);
    const verb = operation === "pauseRun" ? "pause" : "resume";
    // The key's origin is kept on the command itself (runs-over-store.pauseOrResume): a retry after a restart lost the
    // kept answer, or one sent to another server on the store, finds it there and writes nothing.
    const answer = await idempotent(req, `/runs/${run.id}/${verb}`, {}, async (origin) => {
      const { paused, replayed } = await (verb === "pause" ? pauseRunOverStore : resumeRunOverStore)(store, run, origin?.key);
      const { status } = await runStatusState(run.id);
      return { status: 200, body: { run_id: run.id, paused, status }, ...(replayed ? { headers: { "idempotent-replayed": "true" } } : {}) };
    });
    return send(res, answer.status, answer.body, answer.headers);
  }

  async function archive(req: IncomingMessage, res: ServerResponse, id: string, operation: "archiveRun" | "unarchiveRun") {
    const run = await needRun(id);
    await archiveRun(store, run.id, operation === "archiveRun");
    return send(res, 200, await readView(req, run.id));
  }

  return { stop, pauseOrResume, archive };
}
