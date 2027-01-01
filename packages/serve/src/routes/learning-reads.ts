import type { IncomingMessage, ServerResponse } from "node:http";
import { send } from "../http-reply.js";
import { decodeRouteParam } from "../http-request.js";
import { learningOfAgentNow } from "../agent-run-learning.js";
import type { AgentEntry } from "../agents-store.js";
import { BODY_FIELDS } from "../body-fields.js";
import { envAtPlace } from "../claude-login.js";
import { ApiError, invalid } from "../errors.js";
import { auditsOffWords, auditWriterOf, type readAudits, servingLinesOf } from "../learn/audit.js";
import { championOf, promotionsOf, promotionsShown, servingOf, servingStateOf, shownDeep } from "../learn/promote.js";
import { workflowNodesOf } from "../learn/workflow-nodes.js";
import { costCsv, learningCostQuery } from "../learning-cost.js";
import { learningModelOf } from "../learning-model.js";
import { agentLearning, learningLog, readLearnedFile, sendText, type Shown, workflowAtDigest, workflowRevisions } from "../learning-routes.js";
import { auditLoopOf, COMPILE_AFTER_MAX } from "../learning-setting.js";
import { nativeOf } from "../native/binding.js";
import { type Place, resolvePlace } from "../place.js";
import type { servedRunDiff, servedRunLearning } from "../run-learning-served.js";
import { noServerKeyFor } from "../run-model-key.js";
import { notAuditableOf } from "../runner/audit.js";
import { askReplay, checkDefinition, checkWaitsOf, type ReplayAsk, ReplayRefused, replayView } from "../runner/promotion.js";
import { sdkOf } from "../sdk/runs.js";
import { agentCostOverStore, agentLearningOverStore, costStopOverStore } from "../store-reads/learning.js";
import type { AgenticBody, Store } from "../store/index.js";
import { type Json, unknownFields } from "../validate.js";

async function managedDigest(store: Store, { agent, revision }: AgentEntry) {
  const body = revision?.body as AgenticBody | undefined;
  return revision?.kind === "agentic" && body && !sdkOf(body) && !nativeOf(body) && !body.cli_learning ? (await checkDefinition(store, agent.id, revision)).matching : undefined;
}

interface LearningReadDeps {
  readonly store: Store;
  auditsOfAgent(id: string): ReturnType<typeof readAudits>;
  getEnv(): NodeJS.ProcessEnv;
  fallbackPlace(kind: "agentic" | "workflow", tools: readonly unknown[]): Promise<Place>;
  needRun(id: string): Promise<{ readonly id: string }>;
  readRunLearning(runId: string): ReturnType<typeof servedRunLearning>;
  readRunDiff(runId: string): ReturnType<typeof servedRunDiff>;
  needAgent(id: string): Promise<AgentEntry>;
  needRunnableAgent(id: string): Promise<AgentEntry>;
  bodyOf(req: IncomingMessage): Promise<Json>;
  agentWrite<T>(id: string, work: () => Promise<T>): Promise<T>;
  learningShown(id: string): Promise<Shown>;
  replayAskOf(entry: AgentEntry): ReplayAsk;
}

const replayParts = (pattern: RegExp, path: string, operation: string) => pattern.exec(path)!.map((part) => decodeRouteParam(part, operation));

export function learningReadRoutes({
  store, needAgent, needRunnableAgent, bodyOf,
  agentWrite, learningShown, replayAskOf,
  getEnv, fallbackPlace, auditsOfAgent,
  needRun, readRunLearning, readRunDiff,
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

  async function getAgentLearning(res: ServerResponse, id: string) {
    const entry = await needAgent(id);
    // The agent's learning view: its corrections, workflows and log from its learning rows; its run-fared counts and
    // its impact over the one store (agentLearningOverStore), from each run's launch, journal and learning end.
    const { counts, impact } = await agentLearningOverStore(store, id);
    // Each workflow's status past its README.md's: where it stands as GET .../learning/promotions says it (servingStateOf
    // over the same records and the money rule's decision, costStopOverStore), so the view never says a workflow serves
    // that does not run first.
    const records = await promotionsOf(store.learning, id);
    const costStop = await costStopOverStore(store, id);
    const body = entry.revision?.body as AgenticBody | undefined;
    const modelEnv = !body || sdkOf(body) || nativeOf(body) ? getEnv() : envAtPlace(getEnv(), resolvePlace(body.place as Place | undefined, await fallbackPlace(entry.revision!.kind === "workflow" ? "workflow" : "agentic", body.tools ?? [])));
    // A workflow whose check waits for more of the agent's runs says how many more (promotion.ts checkWaitsOf).
    const expected = await managedDigest(store, entry);
    const waits = await checkWaitsOf({ store, expected, revision: entry.revision, agentId: id, shown: () => learningShown(id) }, records);
    return send(res, 200, { ...await agentLearning(store, id, await learningShown(id), counts, impact, (workflow) => servingStateOf(records, workflow, costStop, expected), (workflow) => waits.get(workflow)), learning_model: await learningModelOf(modelEnv, entry.revision) });
  }

  async function listLearningPromotions(res: ServerResponse, id: string) {
    const entry = await needAgent(id);
    // Each learned workflow's promotion records, oldest first (learn/promote.ts): its check's numbers and decisions,
    // its holds (a check's, an audit's). Every text in them cut as the other learning reads cut theirs
    // (promotionsShown: a reason as well as each workflow's name). Beside what serves, each one's state, its check's
    // numbers and its audit line (learn/audit.ts servingLinesOf), at the agent's numbers.
    const records = await promotionsOf(store.learning, id);
    const shown = await learningShown(id);
    const expected = await managedDigest(store, entry);
    const shownRead = promotionsShown(records, shown, expected);
    // A ledger that can't be read now leaves each audit line at no rows, never the read refused.
    // The audit numbers its agent-level readers take (agent-run-learning.ts): the newer of its newest asking run's and its revision's.
    const loop = auditLoopOf(await learningOfAgentNow(store, id, entry.revision));
    // Each one's state with the money rule's decision a run's launch reads (costStopOverStore): a champion it stopped
    // running first reads `stopped`.
    const lines = servingLinesOf(records, await auditsOfAgent(id).catch(() => []), loop, await costStopOverStore(store, id), expected);
    // Why its runs are never audited, when the agent can call a tool that writes (learn/audit.ts auditWriterOf, the
    // rule startAudit reads); and how many of the serving revision's runs a trigger started (never audited).
    const writer = auditWriterOf(entry.revision ?? undefined);
    const auditsOff = writer === undefined ? null : shown.text(auditsOffWords(writer));
    // The champion's own revision, read by its recorded digest from the workflow's versions. Its nodes with their tiers
    // and code checks, and the check it was promoted on; nodes null when no version holds its text (or the rows can't
    // be read now).
    const championRead = async (workflow: string, digest: string) => {
      const champion = championOf(records, workflow);
      const record = champion?.digest === digest ? champion : undefined;
      const read = await workflowAtDigest(store, id, workflow, digest).catch(() => undefined);
      let doc: unknown;
      try {
        doc = read ? JSON.parse(read.text) : undefined;
      } catch {
        doc = undefined;
      }
      return shownDeep({ digest, commit: read?.commit ?? null, nodes: doc === undefined ? null : workflowNodesOf(doc), check: record?.check ?? null }, shown);
    };
    const serving = await Promise.all(servingOf(records, expected).map(async (one, i) => ({
      ...shownRead.serving[i]!, ...lines[i]!, audits_off: auditsOff,
      not_auditable: one.digest === null ? 0 : await notAuditableOf(store, id, one.workflow, one.digest, loop).catch(() => 0),
      champion: one.digest === null ? null : await championRead(one.workflow, one.digest),
    })));
    return send(res, 200, { agent: id, promotions: shownRead.promotions, serving });
  }

  async function listLearningAudits(res: ServerResponse, id: string) {
    await needAgent(id);
    // The audit ledger (the agent's audit records, learn/audit.ts), oldest first: each workflow's name and every other text cut as the
    // promotions read cuts its own.
    const shown = await learningShown(id);
    const rows = await auditsOfAgent(id);
    return send(res, 200, { agent: id, audits: rows.map((row) => ({ ...row, workflow: shown.name(row.workflow), run: shown.text(row.run), shadow_run: row.shadow_run === null ? null : shown.text(row.shadow_run), digest: shown.text(row.digest) })) });
  }

  async function getRunLearning(res: ServerResponse, id: string) {
    const run = await needRun(id);
    // The run's learning view over the store (learning-1's runLearningOverStore): its end, the notes it was given and its seed
    // from its launch, what it holds for the owner's OK as the store's run view reads it (at its agent's newest save), as main.
    // Cut by the run's one cut, and refused for a withheld run (run-learning-served.ts).
    return send(res, 200, await readRunLearning(run.id));
  }

  async function getRunLearningDiff(res: ServerResponse, id: string) {
    const run = await needRun(id);
    // The run's learning diff over the store (learning-routes.ts runDiffOverStore): its merge from its agent's learning
    // folder, else its kept proposal's notes against its seed, else no file against the seed its launch names. Cut by the
    // run's one cut, and refused for a withheld run, as its learning is (run-learning-served.ts).
    return send(res, 200, await readRunDiff(run.id));
  }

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
    const [, , name, digest] = replayParts(pattern, path, "startLearnedWorkflowReplay");
    // Its replay runs are started by no caller, with no model key: none to spend on a server that holds none.
    const keyless = noServerKeyFor(getEnv(), "An owner's replay");
    if (keyless) throw new ApiError("not_continuable", keyless);
    // Reserved in the agent's promotions record, in its delete turn (agentWrite), as every write to its learning is.
    const started = await agentWrite(id, () => replayAsked(() => askReplay(replayAskOf(entry), name!, digest!, inputs as "held" | number)));
    return send(res, 202, started, { location: `/v2/agents/${encodeURIComponent(id)}/learning/workflows/${encodeURIComponent(name!)}/revisions/${encodeURIComponent(digest!)}/replays/${started.replay}` });
  }

  async function getLearnedWorkflowReplay(res: ServerResponse, id: string, pattern: RegExp, path: string) {
    const entry = await needAgent(id);
    const [, , name, digest, replayId] = replayParts(pattern, path, "getLearnedWorkflowReplay");
    const view = await replayAsked(() => replayView(replayAskOf(entry), name!, digest!, replayId!));
    // Its words cut as the promotions list cuts a record's (promotionsShown).
    const shown = await learningShown(id);
    return send(res, 200, { ...view, workflow: shown.name(view.workflow), ...(view.reason !== undefined ? { reason: shown.text(view.reason) } : {}) });
  }

  return {
    getAgentLearning, listLearningPromotions, listLearningAudits, getRunLearning, getRunLearningDiff,
    getLearningCost, listLearningLog, listLearnedWorkflowRevisions, readLearningFile,
    startLearnedWorkflowReplay, getLearnedWorkflowReplay,
  };
}
