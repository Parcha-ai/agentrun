// GET /runs/{id}/learning and GET /runs/{id}/learning/diff over the store: the run's learning view (store-reads/learning.ts
// runLearningOverStore) and its learning diff (learning-routes.ts runDiffOverStore), each cut by the run's one cut
// (run-cut.ts) as its words are: every secret this server keeps and every sign-in pointer the run was handed, and every
// pointer of its agent's own sign-ins, live and forgotten (agentPointers), as the agent's learning routes cut them, so a
// note's name, a patch or a proposal's words holding one shows none of it. A run whose hand can't be read back here is
// refused (403, in the view's words), as its graph and its files are; so is one whose agent's sign-in can't be.
import type { ServerResponse } from "node:http";
import { ApiError } from "./errors.js";
import { agentPointers, WITHHELD_LEARNING } from "./handed-values.js";
import { printable } from "./learn/index.js";
import { type ItemStatus, secretsShown } from "./learning.js";
import { callerNow } from "./run-caller.js";
import { runCutValues } from "./run-cut.js";
import { type SignInReader, WITHHELD_SIGN_IN } from "./run-view.js";
import { runLearningOverStore } from "./store-reads/learning.js";
import { agentLoopOverStore } from "./store-reads/loop.js";
import { runDiffOverStore } from "./learning-routes.js";
import type { Store } from "./store/store.js";

type CutDeps = { serverSecrets: () => string[]; signIns?: SignInReader; sealKey: Buffer | undefined };
type LearningDeps = CutDeps & { statuses?: (agentId: string) => Promise<ReadonlyMap<string, ItemStatus> | undefined> };
type AgentSources = Pick<CutDeps, "serverSecrets" | "signIns">;

/** What run `runId`'s learning reads are cut of: the run's one cut and its agent's own sign-in pointers. ApiError forbidden
 *  for a withheld run, and for one whose agent has a pointer that can't be read here (its learning may hold it). */
async function learningCutOf(deps: CutDeps, store: Store, runId: string): Promise<string[]> {
  const cut = await runCutValues(deps, store, runId);
  if (cut === "unreadable") throw new ApiError("forbidden", WITHHELD_SIGN_IN);
  const agentId = (await store.runs.get(runId))?.agentId;
  const pointers = agentId ? await agentPointers(deps.signIns, agentId) : [];
  if (pointers === "unreadable") throw new ApiError("forbidden", WITHHELD_LEARNING);
  return [...cut.values, ...pointers];
}

/** Run `runId`'s learning as GET /runs/{id}/learning serves it, or ApiError forbidden for a withheld run. */
export async function servedRunLearning(deps: LearningDeps, store: Store, runId: string) {
  const values = await learningCutOf(deps, store, runId);
  return runLearningOverStore(store, runId, secretsShown(values), values, deps.statuses);
}

/** Run `runId`'s learning diff as GET /runs/{id}/learning/diff serves it (learning-routes.ts runDiffOverStore), cut as its
 *  learning is, or ApiError forbidden for a withheld run. */
export async function servedRunDiff(deps: CutDeps, store: Store, data: string, runId: string) {
  return runDiffOverStore(store, runId, secretsShown(await learningCutOf(deps, store, runId)));
}

/** Bind the agent and run learning reads once. A kept answer supplies its own sources when it reads the receipt. */
export function learningViews({ store, data, sealKey, readSources, needAgent, send }: {
  store: Store;
  data: string;
  sealKey: Buffer | undefined;
  readSources: Pick<LearningDeps, "serverSecrets" | "signIns" | "statuses">;
  needAgent(id: string): Promise<unknown>;
  send(res: ServerResponse, status: number, body: unknown): void;
}) {
  const cutDeps = { serverSecrets: readSources.serverSecrets, signIns: readSources.signIns, sealKey };
  const runDeps = { ...cutDeps, statuses: readSources.statuses };

  // The learning routes' cut: the server's secrets and agent `agentId`'s own sign-in pointers, live and forgotten; 403 when
  // one of them can't be read here (agentPointers), never a shorter cut.
  const learningValues = async (agentId: string, from: AgentSources = readSources): Promise<string[]> => {
    const pointers = await agentPointers(from.signIns, agentId);
    if (pointers === "unreadable") throw new ApiError("forbidden", WITHHELD_LEARNING);
    return [...from.serverSecrets(), ...pointers];
  };
  const learningShown = async (agentId: string, from?: AgentSources) => secretsShown(await learningValues(agentId, from));

  async function getLearningLoop(res: ServerResponse, id: string) {
    await needAgent(id);
    // The loop's own record over the one store (store-reads/loop.ts): compile turns, aggregates only.
    // Names cut as the other learning reads cut them; a compile's error texts cut by its run's own cut as its run's
    // learning read cuts them (run-learning-served.ts), and left out when that run's handed values can't be read.
    const shown = await learningShown(id);
    const values = await learningValues(id);
    // "N of compile_after" for the one who reads it: a run of theirs compiles on their own runs (run-caller.ts).
    const read = await agentLoopOverStore(store, id, callerNow() ?? null);
    const compiles = await Promise.all(read.compiles.map(async (one) => {
      const cut = await runCutValues(cutDeps, store, one.run_id).catch(() => "unreadable" as const);
      const workflow = one.workflow === null ? null : shown.name(one.workflow);
      if (cut === "unreadable") return { ...one, workflow, attempts: one.attempts.map(({ ok }) => ({ ok, errors: [] })), draft_errors: [], withheld: true };
      const all = [...values, ...cut.values];
      const said = (error: string) => shown.text(printable({ rule: "workflow", detail: error }, all).detail);
      return { ...one, workflow, attempts: one.attempts.map(({ ok, errors }) => ({ ok, errors: errors.map(said) })), draft_errors: one.draft_errors.map(said), withheld: false };
    }));
    return send(res, 200, { agent: id, completed_runs: read.completed_runs, compiles });
  }

  const readRunDiff = (runId: string) => servedRunDiff(cutDeps, store, data, runId);
  function readRunLearning(runId: string) {
    return servedRunLearning(runDeps, store, runId);
  }

  return { learningValues, learningShown, getLearningLoop, readRunLearning, readRunDiff };
}
