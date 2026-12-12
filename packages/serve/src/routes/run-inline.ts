import type { IncomingMessage } from "node:http";
import type { RunOrigin } from "../agent-rows.js";
import { externalKey, makeRevision, type SaveStamp } from "../agents-store.js";
import { ApiError, type InputIssue, invalid } from "../errors.js";
import { cutHanded, handedSecretValues } from "../handed-values.js";
import { agentlessCall } from "../in-process.js";
import { RUN_LEARNING_USE } from "../learning.js";
import { idempotencyMismatch as mismatch, type StartDeps, startInline, type StartOptions } from "../runs-over-store.js";
import { stepMarks, stepNow } from "../step-marks.js";
import type { runOfOrigin } from "../store-reads/runs.js";
import { type ViewDeps, viewOverStore } from "../store-view.js";
import type { NewRevision, RevisionRow, Store } from "../store/index.js";
import { checkDefinitionBody, definitionBodyIssues, isObject, type Json } from "../validate.js";
import { externalIssues } from "./run-input.js";

type Answer = { status: number; body: unknown; headers?: Record<string, string> };
type View = Awaited<ReturnType<typeof viewOverStore>>;

interface InlineRunDeps<Handed> {
  readonly store: Store;
  readonly agents: {
    request<T>(read: () => Promise<T>): Promise<T>;
    readonly store: { runOfOrigin(key: string): ReturnType<typeof runOfOrigin> };
  };
  readonly harnesses: readonly string[];
  readonly log?: (line: string) => void;
  bodyOf(req: IncomingMessage): Promise<Json>;
  handedBy(req: IncomingMessage): "token" | "owner";
  handedLaunchSecrets(body: Json, by: "token" | "owner"): { body: Json; handed(workspace?: string | null): Promise<Handed> };
  startSeal(handed: Handed): StartOptions["sealed"];
  carriedOf(handed: Handed): Pick<StartOptions, "keys" | "ownModelKey">;
  runBodyIssues(body: Json): InputIssue[];
  saveable(revision: NewRevision, previous: RevisionRow | undefined, options: { workspace: string | null }): Promise<{ stamp: SaveStamp }>;
  idempotent(req: IncomingMessage, path: string, body: Json, work: (origin?: RunOrigin) => Promise<Answer>): Promise<Answer>;
  refuseTakenRunId(body: Json): Promise<void>;
  startDepsFor(body: Json): StartDeps;
  fetchGroupStart(req: IncomingMessage): Pick<StartOptions, "fetchGroup" | "browserSends">;
  scopeOf(): { workspace?: string };
  linkOrigin(req: IncomingMessage): string;
  viewDepsFor(origin: string): ViewDeps;
  withFileWarning(view: View, runId: string, fileIds: unknown): Promise<View>;
  inputAsSent(view: View, runId: string, sent: unknown): Promise<View>;
}

export function inlineRunRoute<Handed extends Parameters<typeof handedSecretValues>[0]>({
  store, agents, harnesses, log, bodyOf, handedBy, handedLaunchSecrets, startSeal, carriedOf,
  runBodyIssues, saveable, idempotent, refuseTakenRunId, startDepsFor, fetchGroupStart, scopeOf,
  linkOrigin, viewDepsFor, withFileWarning, inputAsSent,
}: InlineRunDeps<Handed>) {
  /** POST /runs: a run of an agent another system owns, given inline. The body is POST /agents/{agent_id}/runs' own, but
   *  `revision` (the run's revision is its external version's), with the agent's reference in its source (`external`) and
   *  the agent as POST /agents takes one (`definition`, `skills`, `note`), checked as that route checks it, in its words.
   *  Its first run makes the agent, a version's first run its revision; a later run of the version reuses both
   *  (runs-over-store startInline). The answer is POST /agents/{agent_id}/runs' own: 202 and the run. */
  async function startInlineRun(req: IncomingMessage) {
    const { body, handed } = handedLaunchSecrets(await bodyOf(req), handedBy(req));
    // Its create's step mark (step-marks.ts) holds the body's checks, the inline agent and revision work and the start, as
    // startRunOf's holds a stored agent's.
    const at = stepNow();
    if (isObject(body.definition) && body.definition.cli_learning !== undefined) throw new ApiError("input_invalid", "CLI learning references are registered only through /cli-learning/connections on the source machine.");
    if (isObject(body.definition) && body.definition.native !== undefined) throw new ApiError("input_invalid", "Native references are registered only through /native/connect on the source machine; an inline definition cannot create one.");
    const { external, definition, skills, note, revision: pinned, ...run } = body;
    const given = { definition, ...(skills !== undefined ? { skills } : {}), ...(note !== undefined ? { note } : {}) };
    const issues: InputIssue[] = [
      ...externalIssues(external),
      ...(pinned !== undefined ? [{ field: "revision", reason: "not_allowed", message: "An inline run pins no revision: it runs the revision of its external version.", fix: "Remove revision." }] : []),
      // An inline run's learning is "use" or absent: only a run of a stored agent asks to learn with its own settings.
      ...(isObject(run.learning) ? [{ field: "learning", reason: "not_an_option", message: `An inline run's learning is "${RUN_LEARNING_USE}" or absent: only a run of a stored agent (POST /agents/{agent_id}/runs) asks to learn with its own settings.`, fix: `Send learning "${RUN_LEARNING_USE}", or none.` }, ...runBodyIssues({ ...run, learning: RUN_LEARNING_USE })] : runBodyIssues(run)),
      ...definitionBodyIssues(given, { harnesses }),
      // The agent's id is this server's, one per external reference, and its version is the reference's.
      ...(["id", "version"] as const).flatMap((key) => (isObject(definition) && definition[key] !== undefined ? [{ field: `definition.${key}`, reason: "not_allowed", message: `An inline agent's ${key} is its external reference's: the definition names none.`, fix: `Remove definition.${key}.` }] : [])),
    ];
    if (issues.length) throw invalid(issues);
    const checked = checkDefinitionBody(given, { harnesses });
    const made = makeRevision(checked.definition, checked.skills ?? {}, checked.note);
    // A version's first run is its save: refused where POST /agents refuses the definition (one this host can never run),
    // its MCP tools pinned as a save pins them (a server down keeps the agent's current pin when this version grants nothing
    // new from it). A version already stored is a run of its revision, as a run of a stored agent is: no save, nothing
    // listed here, its pin as stored (one stored with no pin is pinned at this run, StartDeps.pinFirst). What this host
    // still lacks for either is the run's own refusal (prepareLaunch's runnable).
    const ref = external as { source: string; kind: string; id: string; version: string | number };
    const mapped = await store.agents.byExternal(externalKey(ref));
    const stored = mapped ? await store.agents.externalRevision(mapped.id, String(ref.version)) : undefined;
    const current = !stored && mapped?.currentRevision ? await store.agents.revision(mapped.currentRevision) : undefined;
    const revision = stored ? made : { ...made, ...(await saveable(made, current, { workspace: mapped ? (await store.agents.workspace(mapped.id)) ?? null : null })).stamp };
    const inline = {
      external: { source: ref.source, kind: ref.kind, id: ref.id, version: String(ref.version) },
      name: checked.definition.name as string,
      description: typeof checked.definition.description === "string" ? checked.definition.description : null,
      revision,
      ...(stored ? { stored } : {}),
    };
    return idempotent(req, "/runs", body, async (origin) => {
      // A run the store started under this key, though no answer was kept (its server went down first): that run, as it is now.
      const first = origin && (await agents.request(() => agents.store.runOfOrigin(origin.key)));
      if (first) {
        if (first.existing?.fingerprint !== origin.fingerprint) throw mismatch();
        const headers: Record<string, string> = { location: `/v2/runs/${first.runId}`, "idempotent-replayed": "true" };
        return { status: 202, body: await inputAsSent(await withFileWarning(await viewOverStore(store, first.runId, viewDepsFor(linkOrigin(req))), first.runId, run.file_ids), first.runId, run.input), headers };
      }
      await refuseTakenRunId(run);
      // An inline agent already stored is in its own workspace: its runs call that workspace's servers.
      const secrets = await handed(mapped ? ((await store.agents.workspace(mapped.id)) ?? null) : undefined);
      const seal = startSeal(secrets);
      // What the server writes of the start (its input, which the run's title is read from) is cut of what it hands.
      // A computer held with no agent: only the held computers' own start says so, on its in-process call (AGENTLESS). Made
      // in a workspace, the run is that workspace's own (StartOptions.workspace): its agent is in none.
      const started = await startInline(store, startDepsFor(run), inline, cutHanded(run, handedSecretValues(secrets)), { ...(origin ? { origin } : {}), ...(seal ? { sealed: seal } : {}), ...carriedOf(secrets), ...fetchGroupStart(req), ...(agentlessCall(req) ? { agentless: agentlessCall(req), ...scopeOf() } : {}) });
      if (started.state === "queued") {
        const mark = stepMarks(started.id, log);
        mark("run.create", at);
        mark("run.queued", stepNow());
      }
      return { status: 202, body: await inputAsSent(await withFileWarning(await viewOverStore(store, started.id, viewDepsFor(linkOrigin(req))), started.id, run.file_ids), started.id, run.input), headers: { location: `/v2/runs/${started.id}` } };
    });
  }

  return startInlineRun;
}
