import type { IncomingMessage, ServerResponse } from "node:http";
import { type AgentEntry, type AgentsStore, type agentRevision, agentView, etagOf, pastVersion, refuseExternal, setCurrentRevision } from "../agents-store.js";
import { apiOnlyTurnsOn } from "../api-only.js";
import { BODY_FIELDS } from "../body-fields.js";
import { ApiError, type InputIssue, invalid } from "../errors.js";
import { harnessOfBody } from "../harness.js";
import type { createIdempotency } from "../idempotency.js";
import { nativeOf, nativeModelOverrides, nativeExecutionOverrides, NATIVE_MODEL_SETTINGS_UNSUPPORTED, NATIVE_EXECUTION_SETTINGS_UNSUPPORTED } from "../native/binding.js";
import { sdkOf } from "../sdk/runs.js";
import type { signInsOverStore } from "../sign-ins-store.js";
import { sourceSyncOf } from "../source-sync/types.js";
import { cliLearningOf } from "../store/agent-body.js";
import type { MutationKey } from "../store/mutation-receipt.js";
import type { Settings } from "../store/index.js";
import { refuseImportTarget } from "../workspace/disk-import.js";
import type { Triggers } from "../triggers.js";
import { ID, isObject, type Json, stable, unknownFields } from "../validate.js";

type Answer = { status: number; body: unknown; headers?: Record<string, string> };
type Saved = { entry: AgentEntry; warnings: InputIssue[] };

interface AgentWriteDeps {
  readonly store: AgentsStore & { settings: Settings };
  readonly triggers: Pick<Triggers, "agentArchived" | "agentUnarchived">;
  revisionOf(id: string, revision: string): ReturnType<typeof agentRevision>;
  restoreTriggers(): boolean;
  embeddedBackend(req: IncomingMessage): boolean;
  readonly editing: WeakMap<IncomingMessage, AgentEntry>;
  needAgent(id: string): Promise<AgentEntry>;
  signIns: Pick<ReturnType<typeof signInsOverStore>, "forget">;
  agentWrite<T>(id: string, work: () => Promise<T>): Promise<T>;
  /** `copies`: the DELETE says that the copies an import made of its runs go too. */
  deleteAgentInTurn(id: string, copies: boolean): Promise<void>;
  dropRemovedUploads(): Promise<void>;
  createAgentOf(body: Json, receipt?: MutationKey): Promise<Saved>;
  reviseAgentOf(entry: AgentEntry, body: Json, options: { contract: boolean; ifCurrent?: string | null }): Promise<Saved>;
  reconcileComputer(id: string): void;
  refuseHarness(harness: string): Promise<void>;
  bodyOf(req: IncomingMessage): Promise<Json>;
  linkOrigin(req: IncomingMessage): string;
  agentExtra(entry: AgentEntry): Promise<Parameters<typeof agentView>[2]>;
  keyedMake: ReturnType<typeof createIdempotency>["keyedMake"];
  send(res: ServerResponse, status: number, body: unknown, headers?: Record<string, string>): void;
}

export function agentWriteRoutes({
  store, triggers, revisionOf, restoreTriggers, embeddedBackend,
  editing, needAgent, agentWrite, deleteAgentInTurn, dropRemovedUploads, createAgentOf, reviseAgentOf,
  signIns,
  reconcileComputer, refuseHarness, bodyOf, linkOrigin, agentExtra, keyedMake, send,
}: AgentWriteDeps) {
  async function createAgent(req: IncomingMessage, res: ServerResponse) {
    const body = await bodyOf(req);
    if (isObject(body.definition) && body.definition.cli_learning !== undefined) throw new ApiError("input_invalid", "CLI learning references are registered only through /cli-learning/connections on the source machine.");
    if (isObject(body.definition) && body.definition.native !== undefined) throw new ApiError("input_invalid", "Native references are registered only through /native/connect on the source machine.");
    const made = async ({ entry, warnings }: Saved): Promise<Answer> =>
      ({ status: 201, body: { ...agentView(entry, linkOrigin(req), await agentExtra(entry)), warnings }, headers: { location: `/v2/agents/${entry.agent.id}`, etag: etagOf(entry) } });
    const answer = await keyedMake(req, "/agents", body,
      async (receipt) => made(await createAgentOf(body, receipt)),
      // The warnings were about the save, whose answer was lost: none is told twice.
      async (id) => made({ entry: await needAgent(id), warnings: [] }));
    return send(res, answer.status, answer.body, answer.headers);
  }

  async function updateDefinition(req: IncomingMessage, res: ServerResponse, id: string) {
    const entry = await needAgent(id);
    editing.set(req, entry);
    const match = req.headers["if-match"];
    if (match !== undefined && match !== etagOf(entry)) throw new ApiError("precondition_failed", `If-Match is ${match}, and the agent's current revision is ${etagOf(entry)}`);
    const body = await bodyOf(req);
    // Two bodies, told apart by one rule: this server's own form holds the definition under `definition`; the
    // contract's is the definition itself, and takes the contract's preconditions: If-Match, and a version past the
    // current one.
    const contract = !("definition" in body);
    const cliEdit=contract?body.cli_learning:isObject(body.definition)?body.definition.cli_learning:undefined;
    if(cliEdit!==undefined&&stable(cliEdit)!==stable(cliLearningOf(entry.revision?.body)))throw new ApiError("input_invalid","CLI learning bindings are changed only through their enrollment endpoints.");
    const nativeEdit = contract ? body.native : isObject(body.definition) ? body.definition.native : undefined;
    if (nativeEdit !== undefined && stable(nativeEdit) !== stable(nativeOf(entry.revision?.body))) throw new ApiError("input_invalid", "Native references are changed only through the native connection endpoints. Normal edits retain the existing reference.");
    // Check explicit native selectors before canonicalization (the ordinary default harness, pi, is not stored).
    const definition = contract ? body : body.definition;
    if (nativeOf(entry.revision?.body) && isObject(definition)) {
      const execution = nativeExecutionOverrides({ ...definition, native: nativeOf(entry.revision?.body) });
      if (execution.length) throw invalid(execution.map(field => ({ field: `definition.${field}`, reason: "not_allowed", message: NATIVE_EXECUTION_SETTINGS_UNSUPPORTED })));
    }
    if (contract) {
      if (match === undefined) throw new ApiError("precondition_failed", "If-Match is required: the agent's ETag, as GET /agents/{agent_id} returned it.");
      if (body.version === undefined || (typeof body.version === "number" && body.version <= entry.version)) throw invalid([{ field: "definition.version", reason: body.version === undefined ? "missing" : "not_an_option", message: `definition.version must be greater than the current one, ${entry.version}`, ...pastVersion(entry.version) }]);
    }
    // The checks above are a fast path on the agent as the request found it, its body read after. The commit reads the
    // agent again in its delete turn (reviseAgentOf, agentWrite): one whose body arrived once the agent was purged is
    // 410, nothing written. The store compares If-Match again inside the commit, so of two edits that read the same
    // revision exactly one lands.
    const { entry: edited, warnings } = await reviseAgentOf(entry, contract ? { definition: body } : body, { contract, ...(match === undefined ? {} : { ifCurrent: entry.revision?.id ?? null }) });
    return send(res, 200, { ...agentView(edited, linkOrigin(req), await agentExtra(edited)), warnings }, { etag: etagOf(edited) });
  }

  async function setCurrent(req: IncomingMessage, res: ServerResponse, id: string) {
    // The body read first, outside the agent's delete turn; the move made in it (agentWrite), as an edit's revision is:
    // one whose body arrives while the agent is purged is 410 (the store refuses it too, AgentPurged).
    const body = await bodyOf(req);
    const moved = await agentWrite(id, async () => {
      const entry = await needAgent(id);
      const extra = unknownFields(body, BODY_FIELDS.setCurrent);
      if (extra.length) throw invalid(extra);
      const revision = body.revision;
      if (typeof revision !== "string" || !ID.test(revision)) throw invalid([{ field: "revision", reason: revision === undefined ? "missing" : "wrong_type", message: "revision is a revision id of this agent" }]);
      const candidate = await revisionOf(id, revision);
      if (!candidate) throw invalid([{ field: "revision", reason: "not_an_option", message: `${revision} is not a revision of the agent ${id}` }]);
      // A revision on a harness this server does not offer (harness-allow.ts) is not made current, as its save would not
      // be. It stays listed and readable.
      const runsHere = !nativeOf(candidate.revision.body) && !cliLearningOf(candidate.revision.body) && !sdkOf(candidate.revision.body);
      if (runsHere) await refuseHarness(harnessOfBody(candidate.revision.body as { harness?: string }));
      if (sourceSyncOf(candidate.revision.body)?.id !== sourceSyncOf(entry.revision?.body)?.id) throw new ApiError("input_invalid", "A revision restore cannot change this agent’s source ownership. Keep a revision from after Move.");
      if (stable(cliLearningOf(candidate.revision.body)) !== stable(cliLearningOf(entry.revision?.body))) throw new ApiError("input_invalid", "A revision restore cannot change the enrolled CLI learning connection.");
      if (stable(nativeOf(candidate.revision.body)) !== stable(nativeOf(entry.revision?.body))) throw new ApiError("input_invalid", "This revision changes the native connection. Reconnect or verify through the native connection controls; ordinary revision restore cannot change its source or connection state.");
      if (nativeOf(candidate.revision.body)) {
        const overrides = nativeModelOverrides(candidate.revision.body);
        if (overrides.length) throw invalid(overrides.map(field => ({ field: `definition.${field}`, reason: "not_allowed", message: NATIVE_MODEL_SETTINGS_UNSUPPORTED })));
        const execution = nativeExecutionOverrides(candidate.revision.body);
        if (execution.length) throw invalid(execution.map(field => ({ field: `definition.${field}`, reason: "not_allowed", message: NATIVE_EXECUTION_SETTINGS_UNSUPPORTED })));
      }
      return setCurrentRevision(store, entry, revision);
    });
    reconcileComputer(id);
    return send(res, 200, agentView(moved, linkOrigin(req), await agentExtra(moved)), { etag: etagOf(moved) });
  }

  async function deleteAgent(res: ServerResponse, id: string, copies: boolean) {
    // Another system's agent deleted whole; one made here purged once archived (agent-delete.ts). One delete of an agent
    // at a time, the agent read in its turn, so a DELETE after one that finished is 404 (deleted) or 204 (purged).
    try {
      await refuseImportTarget(store.settings, id);
      await deleteAgentInTurn(id, copies);
    } finally {
      // An upload its purge took with it is no longer served: also after a purge that committed and then failed, and on
      // the DELETE sent again. A store that cannot answer leaves it to the next DELETE, or the next start's load.
      await dropRemovedUploads().catch(() => undefined);
    }
    res.writeHead(204, { "cache-control": "no-store", "x-content-type-options": "nosniff" });
    return void res.end();
  }

  async function archiveAgent(req: IncomingMessage, res: ServerResponse, id: string, operation: "archiveAgent" | "unarchiveAgent") {
    // An agent another system owns is that system's to keep or drop: archiving it here is refused, as an edit is.
    refuseExternal((await needAgent(id)).agent);
    // No run sweep on archive: a runner reads an archived agent's run rows directly, nothing to sweep.
    // The engine archives (or unarchives) the agent itself: archived, every trigger that runs as it turns off with
    // agent_archived in that same store transaction; unarchived, none turns on. Never archived first by another path,
    // which would turn its triggers off with no reason and leave the answer empty. Both answer the triggers off for
    // the archive, each turned on again by PATCH /triggers/{id} {enabled: true}.
    // In the agent's delete turn (agentWrite): an unarchive sent while its purge runs waits for it and is 410, so no
    // run of it starts between the purge's live check and its tombstone.
    // Restore only what this caller could turn on by PATCH. A device subscription also rechecks its pairing and target.
    const turnOn = restoreTriggers() ? (trigger: { source: { kind: string }; target: { kind: string } }) => apiOnlyTurnsOn(trigger.source.kind, trigger.target.kind, true, embeddedBackend(req)) : undefined;
    const triggersOff = await agentWrite(id, () => (operation === "archiveAgent" ? triggers.agentArchived(id) : triggers.agentUnarchived(id, turnOn)));
    // An archived agent's own computer is deleted (an unarchived one gets a new one at its next persistent run).
    if (operation === "archiveAgent") reconcileComputer(id);
    const entry = await needAgent(id);
    return send(res, 200, { ...agentView(entry, linkOrigin(req), await agentExtra(entry)), triggers_off: triggersOff }, { etag: etagOf(entry) });
  }

  async function forgetSignIn(res: ServerResponse, id: string, second: string | undefined) {
    await needAgent(id);
    let key: string;
    try {
      key = decodeURIComponent(second!);
    } catch {
      throw new ApiError("bad_request", "the sign-in's key is not a valid path segment");
    }
    return send(res, 200, await signIns.forget(id, key));
  }

  return { createAgent, updateDefinition, setCurrent, deleteAgent, archiveAgent, forgetSignIn };
}
