import type { IncomingMessage, ServerResponse } from "node:http";
import type { AgentEntry } from "../agents-store.js";
import { BODY_FIELDS } from "../body-fields.js";
import { ApiError, invalid } from "../errors.js";
import { costCsv, learningCostQuery } from "../learning-cost.js";
import { learningLog, readLearnedFile, sendText, type Shown, workflowRevisions } from "../learning-routes.js";
import { askReplay, type ReplayAsk, ReplayRefused, replayView } from "../runner/promotion.js";
import type { agentCostOverStore } from "../store-reads/learning.js";
import type { Store } from "../store/store.js";
import { type Json, unknownFields } from "../validate.js";

interface LearningReadDeps {
  readonly store: Store;
  readonly agentCostOverStore: typeof agentCostOverStore;
  readonly COMPILE_AFTER_MAX: number;
  needAgent(id: string): Promise<AgentEntry>;
  needRunnableAgent(id: string): Promise<AgentEntry>;
  bodyOf(req: IncomingMessage): Promise<Json>;
  agentWrite<T>(id: string, work: () => Promise<T>): Promise<T>;
  learningShown(id: string): Promise<Shown>;
  replayAskOf(entry: AgentEntry): ReplayAsk;
  replayKeyRefusal(): string | undefined;
  send(res: ServerResponse, status: number, body: unknown, headers?: Record<string, string>): void;
}

const replayParts = (pattern: RegExp, path: string) => pattern.exec(path)!.map((part) => decodeURIComponent(part));

export function learningReadRoutes({
  store, agentCostOverStore, COMPILE_AFTER_MAX, needAgent, needRunnableAgent, bodyOf,
  agentWrite, learningShown, replayAskOf, replayKeyRefusal, send,
}: LearningReadDeps) {
  /** `act`, its ReplayRefused answered as the API's: 404 not_found, or 409 replay_conflict, in its words. */
  const replayAsked = async <T>(act: () => Promise<T>): Promise<T> => {
    try {
      return await act();
    } catch (error) {
      if (error instanceof ReplayRefused) throw new ApiError(error.kind === "missing" ? "not_found" : "replay_conflict", error.message);
      throw error;
    }
  };

  async function getLearningCost(res: ServerResponse, url: URL, id: string) {
    await needAgent(id);
    // The agent's cost per run over the one store (agentCostOverStore): each ended run's figures and path, aggregates only.
    const { limit, csv } = learningCostQuery(url);
    const read = await agentCostOverStore(store, id, limit);
    // Each workflow's name as the other learning reads show it: one that holds a secret or a sign-in's value is cut.
    const shown = await learningShown(id);
    const cost = { ...read, runs: read.runs.map((run) => (run.workflow === null ? run : { ...run, workflow: shown.name(run.workflow) })), workflows: read.workflows.map((one) => ({ ...one, workflow: shown.name(one.workflow) })), bill: { ...read.bill, revisions: read.bill.revisions.map((one) => ({ ...one, workflow: shown.name(one.workflow) })), holds: read.bill.holds.map((one) => ({ ...one, workflow: shown.name(one.workflow), reason: shown.text(one.reason) })) } };
    if (csv) {
      res.writeHead(200, { "content-type": "text/csv; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "content-disposition": `attachment; filename="${id}-cost-per-run.csv"` });
      return void res.end(costCsv(cost.runs));
    }
    return send(res, 200, { agent: id, ...cost });
  }

  async function listLearningLog(res: ServerResponse, url: URL, id: string) {
    await needAgent(id);
    return send(res, 200, await learningLog(store, id, url.searchParams, await learningShown(id)));
  }

  async function listLearnedWorkflowRevisions(res: ServerResponse, url: URL, id: string, second: string | undefined) {
    await needAgent(id);
    return send(res, 200, await workflowRevisions(store, id, second!, url.searchParams, await learningShown(id)));
  }

  async function readLearningFile(res: ServerResponse, id: string, second: string | undefined) {
    await needAgent(id);
    return sendText(res, 200, await readLearnedFile(store, id, second!, await learningShown(id)));
  }

  async function startLearnedWorkflowReplay(req: IncomingMessage, res: ServerResponse, id: string, pattern: RegExp, path: string) {
    const body = await bodyOf(req);
    // An archived agent starts no run: refused before the replay is reserved, as a person's start is.
    const entry = await needRunnableAgent(id);
    const extra = unknownFields(body, BODY_FIELDS.startLearnedWorkflowReplay);
    if (extra.length) throw invalid(extra);
    const inputs = body.inputs === undefined ? "held" : body.inputs;
    if (inputs !== "held" && !(typeof inputs === "number" && Number.isInteger(inputs) && inputs >= 1 && inputs <= COMPILE_AFTER_MAX)) {
      throw new ApiError("bad_request", `inputs is "held" (the runs the revision was last checked on, the default) or a whole number from 1 to ${COMPILE_AFTER_MAX}: that many of the agent's newest completed runs.`);
    }
    const [, , name, digest] = replayParts(pattern, path);
    // Its replay runs are started by no caller, with no model key: none to spend on a server that holds none.
    const keyless = replayKeyRefusal();
    if (keyless) throw new ApiError("not_continuable", keyless);
    // Reserved in the agent's promotions record, in its delete turn (agentWrite), as every write to its learning is.
    const started = await agentWrite(id, () => replayAsked(() => askReplay(replayAskOf(entry), name!, digest!, inputs as "held" | number)));
    return send(res, 202, started, { location: `/v2/agents/${encodeURIComponent(id)}/learning/workflows/${encodeURIComponent(name!)}/revisions/${encodeURIComponent(digest!)}/replays/${started.replay}` });
  }

  async function getLearnedWorkflowReplay(res: ServerResponse, id: string, pattern: RegExp, path: string) {
    const entry = await needAgent(id);
    const [, , name, digest, replayId] = replayParts(pattern, path);
    const view = await replayAsked(() => replayView(replayAskOf(entry), name!, digest!, replayId!));
    // Its words cut as the promotions list cuts a record's (promotionsShown).
    const shown = await learningShown(id);
    return send(res, 200, { ...view, workflow: shown.name(view.workflow), ...(view.reason !== undefined ? { reason: shown.text(view.reason) } : {}) });
  }

  return {
    getLearningCost, listLearningLog, listLearnedWorkflowRevisions, readLearningFile,
    startLearnedWorkflowReplay, getLearnedWorkflowReplay,
  };
}
