import type { IncomingMessage, ServerResponse } from "node:http";
import type { AgentEntry } from "../agents-store.js";
import { BODY_FIELDS } from "../body-fields.js";
import { ApiError, invalid } from "../errors.js";
import { isShadowRun } from "../learn/audit.js";
import { type Grade, GRADE_SOURCES, type GradeSource, gradeView, LABEL_MAX } from "../learn/promote.js";
import { secretsShown, type Shown } from "../learning.js";
import { RUN_PATHS } from "../learning-cost.js";
import { changeWorkflow, correctionsView, correctionsWrite, sendText, textBody } from "../learning-routes.js";
import { holdsReservedKey, RESERVED_SEGMENT } from "../learning-setting.js";
import { purgedRun } from "../purged-workflow.js";
import { readLaunchBody } from "../run-launch.js";
import type { Lister } from "../run-listing.js";
import type { KeptEnd } from "../runner/feedback-round.js";
import { REDACTED } from "../secret-cut.js";
import { FINAL_STATES, LearningRecordRefused, type RunRow, type Store } from "../store/store.js";
import { ID, isObject, type Json, unknownFields } from "../validate.js";

type DraftTools = NonNullable<Parameters<typeof changeWorkflow>[3]["draftTools"]>;
type FileChange = "retireLearningFile" | "approveLearningFile" | "restoreLearningFile";

interface LearningWriteDeps {
  readonly store: Pick<Store, "learning"> & { readonly runs: Pick<Store["runs"], "get" | "launch"> };
  readonly lister: Pick<Lister, "learningChanged">;
  readonly MAX_BODY: number;
  needAgent(id: string): Promise<AgentEntry>;
  learningShown(id: string): Promise<Shown>;
  learningValues(id: string): Promise<string[]>;
  agentWrite<T>(id: string, work: () => Promise<T>): Promise<T>;
  bodyOf(req: IncomingMessage): Promise<Json>;
  runWrite<T>(agentId: string, runId: string, work: () => Promise<T>): Promise<T>;
  lookingBack(row: RunRow): Promise<KeptEnd | undefined>;
  saveGrade(agentId: string, grade: Grade, label: string | undefined): Promise<Grade>;
  auditGrade(row: RunRow, grade: Grade): Promise<void>;
  /** Refuses a grade with words (`label`, which its feedback round sends the run as a steer and reopens it on) from any
   *  caller but a server token, on a run whose computer has open egress: 409, or a retryable 503 while its launch cannot
   *  be read (server.ts). */
  refuseOpenLabel(req: IncomingMessage, runId: string): Promise<void>;
  learnedDraftToolsOf(id: string): ReturnType<DraftTools>;
  reset(id: string): Promise<void>;
  send(res: ServerResponse, status: number, body: unknown, headers?: Record<string, string>): void;
}

// Corrections require a single tag. Workflow changes accept a list. Each parses the raw value itself.
const ifMatch = (req: IncomingMessage) => typeof req.headers["if-match"] === "string" ? req.headers["if-match"] : undefined;

export function learningWriteRoutes({
  store, lister, MAX_BODY, needAgent, learningShown, learningValues, agentWrite, learnedDraftToolsOf, reset, send,
  bodyOf, runWrite, lookingBack, saveGrade, auditGrade, refuseOpenLabel,
}: LearningWriteDeps) {
  async function getLearningCorrections(res: ServerResponse, id: string) {
    await needAgent(id);
    // corrections.md whole, as every run of the agent is served it under # Learned, with its ETag in the body and the header.
    const read = await correctionsView(store, id, await learningShown(id));
    return send(res, 200, read, { etag: read.etag });
  }

  async function putLearningCorrections(req: IncomingMessage, res: ServerResponse, id: string) {
    await needAgent(id);
    const text = await textBody(req, MAX_BODY);
    // What it refuses is what the reads cut: the host's secrets and the agent's sign-in pointers.
    const refuse = await learningValues(id);
    // A write to the agent's learning: in its delete turn (agentWrite), the body read before, outside it.
    const written = await agentWrite(id, () => correctionsWrite(store, id, { text, ifMatch: ifMatch(req), refuse }));
    return send(res, 200, written, { etag: written.etag });
  }

  async function deleteAgentLearning(res: ServerResponse, id: string) {
    // The agent's learning reset (learning-reset.ts), a write to its learning: in its delete turn (agentWrite), which
    // reads the agent there (404 unknown) and refuses one being deleted.
    await agentWrite(id, () => reset(id));
    // A run's list row that read a workflow of the agent's says what the folder says now, at the next list.
    await lister.learningChanged(id);
    res.writeHead(204, { "cache-control": "no-store", "x-content-type-options": "nosniff" });
    return void res.end();
  }

  async function changeLearningFile(req: IncomingMessage, res: ServerResponse, id: string, second: string | undefined, operation: FileChange) {
    await needAgent(id);
    const refuse = await learningValues(id);
    const action = operation === "approveLearningFile" ? "approve" : operation === "restoreLearningFile" ? "restore" : "retire";
    // A change to a workflow is a write to the agent's learning: in its delete turn (agentWrite).
    const written = await agentWrite(id, () => changeWorkflow(store, id, second!, { action, ifMatch: ifMatch(req), refuse, draftTools: () => learnedDraftToolsOf(id) }));
    // A run's list row that read a workflow held for the owner's OK says what the folder says now, at the next list.
    await lister.learningChanged(id);
    return sendText(res, written.status, { ...written, text: secretsShown(refuse).text(written.text) });
  }

  async function gradeRun(req: IncomingMessage, res: ServerResponse, id: string) {
    const row = ID.test(id) ? await store.runs.get(id) : undefined;
    if (!row) throw new ApiError("not_found", `no run ${id}`);
    const body = await bodyOf(req);
    const extra = unknownFields(body, BODY_FIELDS.gradeRun);
    if (extra.length) throw invalid(extra);
    if (typeof body.correct !== "boolean") throw invalid([{ field: "correct", reason: body.correct === undefined ? "missing" : "wrong_type", message: "correct is true or false: whether the run's answer was right" }]);
    if (body.expected !== undefined && !isObject(body.expected)) throw invalid([{ field: "expected", reason: "wrong_type", message: "expected is an object: the fields a right answer's JSON holds" }]);
    if (holdsReservedKey(body.expected)) throw invalid([{ field: "expected", reason: "not_allowed", message: `expected holds no key named ${RESERVED_SEGMENT}, at any depth` }]);
    if (body.source !== undefined && !GRADE_SOURCES.includes(body.source as never)) throw invalid([{ field: "source", reason: "not_an_option", message: `source is one of ${GRADE_SOURCES.join(", ")}` }]);
    if (body.label !== undefined && (typeof body.label !== "string" || body.label.length > LABEL_MAX)) throw invalid([{ field: "label", reason: "wrong_type", message: `label is a string of at most ${LABEL_MAX} characters: the grade's words` }]);
    // A run that reads ended while it still learns from that end (its look-back: store-view.ts lookingBackEnd) is graded
    // once that ends: its row is not ended yet, and the round a grade opens reopens only an ended run.
    if (!FINAL_STATES.includes(row.state) && (await lookingBack(row))) throw new ApiError("run_learning", "The run is still learning from its answer: grade it once that ends.");
    if (!FINAL_STATES.includes(row.state)) throw invalid([{ field: "run_id", reason: "not_allowed", message: "A run is graded once it has ended." }]);
    const m = (isObject(row.metrics as Json) ? row.metrics : {}) as { path?: unknown; workflow?: unknown; workflow_digest?: unknown; workflow_promotion?: unknown };
    if (m.path === "replay") throw invalid([{ field: "run_id", reason: "not_allowed", message: "A replay run is never graded: its answer is scored against the run it replays." }]);
    if (m.path === "audit" || isShadowRun(row.id)) throw invalid([{ field: "run_id", reason: "not_allowed", message: "An audit's shadow run is never graded: grade the run it audits." }]);
    const path = RUN_PATHS.includes(m.path as never) ? (m.path as Grade["path"]) : "agent";
    const grade: Grade = {
      run: row.id, correct: body.correct, ...(body.expected !== undefined ? { expected: body.expected as Record<string, unknown> } : {}), source: (body.source as GradeSource | undefined) ?? "feedback", at: new Date().toISOString(), path,
      ...(typeof m.workflow === "string" ? { workflow: m.workflow } : {}), ...(typeof m.workflow_digest === "string" ? { digest: m.workflow_digest } : {}),
      ...(typeof m.workflow_promotion === "number" ? { promotion: m.workflow_promotion } : {}),
    };
    // Words with it reopen an ended run for a turn on them (runner/feedback-round.ts): on a run whose computer has open
    // egress, a server token's alone, refused before anything is written. A grade with none writes only the grade.
    if (typeof body.label === "string" && body.label.trim()) {
      await refuseOpenLabel(req, row.id);
      // A run held to a turn budget spends its own model key alone, and a correction round hands none
      // (runner/feedback-round.ts openFeedbackRound opens none for it): its words would be dropped. Refused here, before
      // anything is written, so the caller keeps them and sends them as a follow-up that brings the run's own key.
      // A launch that can't be read is refused too (retryable): taken, a protected run's words would be dropped unread.
      const launched = await store.runs.launch(row.id).catch(() => null);
      if (launched === null) throw new ApiError("unavailable", "The run's launch could not be read, so a grade's words aren't taken now. Nothing was written; send the grade again.");
      const launch = readLaunchBody(launched?.body);
      if (launch?.features?.turn_budget_v1 === true && launch.hostScope !== undefined) {
        const message = "This run is held to a turn budget, so a grade's words open no correction round on it: send the correction as a follow-up message with model_key. A grade without words is kept.";
        throw new ApiError("not_continuable", message, { fields: [{ field: "label", reason: "not_allowed", message }], details: { reason: "turn_budget" } });
      }
    }
    // The grade and its audit row are written to the agent's learning in its delete turn (agentWrite): a grade whose body
    // came in while a DELETE ran waits for it and finds the agent gone, so nothing is written after its learning went.
    const kept = await runWrite(row.agentId, row.id, async () => {
      // Kept with what it asks of the run's learning (runner/feedback-round.ts): nothing, or a look-back.
      // Its feedback round is a turn with no caller's model key: on the server's key for the run's route, else not opened
      // (never for a run that asked to learn: it spends its own key alone, feedback-round.ts openFeedbackRound).
      // A purge of the run from another process, past the check above: the grade's write refuses it in its own
      // transaction (Store.learning changeRecords), nothing written, and it answers as a purged run's grade does.
      const graded = gradeView(await saveGrade(row.agentId, grade, typeof body.label === "string" ? body.label : undefined).catch(async (error) => {
        const now = error instanceof LearningRecordRefused ? await store.runs.get(row.id) : undefined;
        throw now && now.purgedAt !== null ? purgedRun(now) : error;
      }));
      // A grade of a run its learned workflow answered alone is an audit row too (runner/audit.ts gradeRow): the hold rule
      // reads it with the shadows'. A row not written now is logged, never the grade refused.
      await auditGrade(row, grade);
      return graded;
    });
    // Its workflow's name cut as GET /runs/{id}/learning cuts it (learningShown); withheld whole when that cut can't be
    // read (the grade is kept by then: never a shorter cut, never a refusal of a grade it kept).
    const shown = await learningShown(row.agentId).catch(() => undefined);
    return send(res, 200, { ...kept, workflow: kept.workflow === null ? null : shown ? shown.name(kept.workflow) : REDACTED });
  }

  return { getLearningCorrections, putLearningCorrections, deleteAgentLearning, changeLearningFile, gradeRun };
}
