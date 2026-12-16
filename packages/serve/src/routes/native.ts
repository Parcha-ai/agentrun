import type { IncomingMessage, ServerResponse } from "node:http";
import { send } from "../http-reply.js";
import { decodeRouteParam } from "../http-request.js";
import { type AgentEntry, agentView } from "../agents-store.js";
import type { ApiToken } from "../api-token.js";
import { CliLearningConnections } from "../cli-learning/connections.js";
import { ApiError } from "../errors.js";
import { nativeOf } from "../native/binding.js";
import { connectNative, updateNative, verifyConnection } from "../native/connection.js";
import { discoverNative } from "../native/discovery.js";
import { nativeEnvironment } from "../native/environment.js";
import { REMOTE_HISTORY_BODY_BYTES } from "../native/history.js";
import { RemoteConnectors, REMOTE_COMPLETION_BODY_BYTES, verifyRemote } from "../native/remote.js";
import { isNativeRuntime } from "../native/runtimes.js";
import type { SourceSnapshot } from "../native/source-snapshot-types.js";
import { cliAdoptionResolver } from "../source-sync/adoption.js";
import { SourcePreparationError } from "../source-sync/prepare.js";
import { SOURCE_FAILURES, type SourceFailureCode } from "../source-sync/registry.js";
import { SOURCE_BODY_BYTES, type sourceService } from "../source-sync/service.js";
import { SnapshotError, validateSourceSnapshot } from "../source-sync/snapshots.js";
import type { Store } from "../store/index.js";
import { isObject, type Json } from "../validate.js";

type Match = { name: string; pattern: RegExp };

function rethrowReconcileError(error: unknown): void {
  if (!(error instanceof SourcePreparationError) && !(error instanceof ApiError && error.status < 500)) throw error;
}

interface NativeDeps {
  readonly store: Store;
  readonly MAX_BODY: number;
  readonly tokens: readonly ApiToken[];
  readonly sdkSecret: string;
  readonly sources: Pick<ReturnType<typeof sourceService>, "forConnector">;
  agentWrite<T>(id: string, work: () => Promise<T>): Promise<T>;
  bodyOf(req: IncomingMessage, max?: number): Promise<Json>;
  needAgent(id: string): Promise<AgentEntry>;
  linkOrigin(req: IncomingMessage): string;
  agentExtra(entry: AgentEntry): Promise<Parameters<typeof agentView>[2]>;
  servesOthers(): boolean;
  mayCapture(): Promise<void>;
  grantLocal(id: string, consent: unknown): Promise<unknown>;
  grantSync(id: string): Promise<unknown>;
  revokeLocal(id: string): Promise<void>;
  sweepLocalSources(): Promise<void>;
}

export function nativeRoutes({
  store, bodyOf, needAgent, linkOrigin, agentExtra, servesOthers,
  MAX_BODY, tokens, sdkSecret, sources, agentWrite,
  mayCapture, grantLocal, grantSync, revokeLocal, sweepLocalSources,
}: NativeDeps) {
  async function registerRemoteConnector(req: IncomingMessage, res: ServerResponse) {
    const credential = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
    return send(res, 200, await new RemoteConnectors(store).register(credential, await bodyOf(req)));
  }

  async function revokeRemoteConnector(req: IncomingMessage, res: ServerResponse, found: Match, path: string) {
    const connectorId = decodeRouteParam(found.pattern.exec(path)![1]!, found.name);
    const broker = new RemoteConnectors(store);
    await broker.authenticate(connectorId, String(req.headers.authorization).slice(7));
    return send(res, 200, await broker.revoke(connectorId));
  }

  async function connectorRequest(req: IncomingMessage, res: ServerResponse, found: Match, path: string) {
    const parts = found.pattern.exec(path)!;
    const connectorId = decodeRouteParam(parts[1]!, found.name);
    const broker = new RemoteConnectors(store);
    await broker.authenticate(connectorId, String(req.headers.authorization ?? "").replace(/^Bearer /, ""));
    // History pages and command completions have separate bounded contracts; other JSON keeps MAX_BODY.
    const limit = found.name === "importRemoteHistory" ? REMOTE_HISTORY_BODY_BYTES
      : found.name === "completeRemoteCommand" ? REMOTE_COMPLETION_BODY_BYTES : found.name === "publishSourceSync" ? SOURCE_BODY_BYTES : MAX_BODY;
    const body = await bodyOf(req, limit);
    if (found.name === "importRemoteTarget") return send(res, 200, await broker.importTarget(connectorId, body, cliAdoptionResolver(store, new CliLearningConnections(store, sdkSecret))));
    if (found.name === "importRemoteHistory") return send(res, 200, await broker.importHistory(connectorId, decodeRouteParam(parts[2]!, found.name), body, [...tokens.map((entry) => entry.token),String(req.headers.authorization??"").replace(/^Bearer /,"")]));
    if (["grantSourceSync", "publishSourceSync", "sourceSyncFailure"].includes(found.name)) {
      const targetId = decodeRouteParam(parts[2]!, found.name), target = await broker.syncAuthority(connectorId, targetId);
      const scoped = sources.forConnector(broker, connectorId, targetId);
      if (found.name === "grantSourceSync") {
        if (Object.keys(body).length) throw new ApiError("input_invalid", "A sync grant takes an empty object; export authority comes from connector enrollment.");
        const granted = await agentWrite(target.agentId, async () => {
          const record = await scoped.grant(target.agentId);
          // Account/environment prerequisites can recover while source bytes stay unchanged.
          try { await scoped.reconcile(target.agentId); }
          catch (error) { rethrowReconcileError(error); }
          return record;
        });
        return send(res, 200, granted);
      }
      const allowed = found.name === "publishSourceSync" ? ["generation", "sequence", "snapshot"] : ["generation", "sequence", "code"];
      if (Object.keys(body).some(key => !allowed.includes(key)) || typeof body.generation !== "string" || !Number.isSafeInteger(body.sequence) || Number(body.sequence) < 0) throw new ApiError("input_invalid", "Supply the current sync generation and a non-negative sequence.");
      if (found.name === "sourceSyncFailure") {
        if (typeof body.code !== "string" || !Object.hasOwn(SOURCE_FAILURES, body.code)) throw new ApiError("input_invalid", "Choose a supported source failure code.");
        return send(res, 200, await agentWrite(target.agentId, () => scoped.failed(target.agentId, { generation: body.generation as string, sequence: Number(body.sequence), code: body.code as SourceFailureCode })));
      }
      if (!isObject(body.snapshot)) throw new ApiError("input_invalid", "Supply a complete source snapshot envelope.");
      try {
        // Even an idempotent replay must carry a valid bounded envelope; a matching digest is not validation.
        validateSourceSnapshot(body.snapshot as unknown as SourceSnapshot);
        const saved = await agentWrite(target.agentId, async () => {
          const published = await scoped.publish(target.agentId, { generation: body.generation as string, sequence: Number(body.sequence), snapshot: body.snapshot as unknown as SourceSnapshot });
          // Publication is durable even when a new setup cannot yet be applied; the owner sees its readiness reason.
          try { await scoped.reconcile(target.agentId); }
          catch (error) { rethrowReconcileError(error); }
          return published;
        });
        return send(res, 200, saved);
      } catch (error) {
        if (error instanceof SnapshotError) throw new ApiError("input_invalid", error.message);
        throw error;
      }
    }
    if (found.name === "pollRemoteConnector") return send(res, 200, await broker.poll(connectorId, body));
    const commandId = decodeRouteParam(parts[2]!, found.name);
    return send(res, 200, found.name === "remoteCommandEvents" ? await broker.events(connectorId, commandId, body) : await broker.complete(connectorId, commandId, body));
  }

  async function listConnectors(res: ServerResponse) {
    return send(res, 200, await new RemoteConnectors(store).list());
  }

  async function enroll(req: IncomingMessage, res: ServerResponse) {
    return send(res, 200, await new RemoteConnectors(store).enroll(await bodyOf(req)));
  }

  async function revoke(res: ServerResponse, id: string) {
    return send(res, 200, await new RemoteConnectors(store).revoke(id));
  }

  async function discover(req: IncomingMessage, res: ServerResponse) {
    const body=await bodyOf(req);
    if(typeof body.project!=="string" || (body.runtime!==undefined && !isNativeRuntime(body.runtime))) throw new ApiError("input_invalid","Choose the project directory on this source machine and a supported CLI runtime.");
    return send(res,200,await discoverNative({project:body.project,...(body.runtime?{runtime:body.runtime}:{}),env:nativeEnvironment()}));
  }

  async function connect(req: IncomingMessage, res: ServerResponse) {
    const { source_sync, ...body } = await bodyOf(req);
    if (source_sync !== undefined) await mayCapture();
    const entry=await connectNative(store,body);
    if (source_sync !== undefined) { await grantLocal(entry.agent.id, source_sync); await grantSync(entry.agent.id); void sweepLocalSources(); }
    return send(res,200,{agent:agentView(entry,linkOrigin(req),await agentExtra(entry)),native:nativeOf(entry.revision?.body)});
  }

  async function get(res: ServerResponse, id: string) {
    const entry=await needAgent(id);
    const native=nativeOf(entry.revision?.body);
    return send(res,200,{native:native?.remote?await new RemoteConnectors(store).status(native):native??null});
  }

  async function verify(res: ServerResponse, id: string) {
    const before=await needAgent(id);
    if(!nativeOf(before.revision?.body)?.remote && servesOthers())throw new ApiError("forbidden","Local native verification must run on the source machine.");
    const entry=nativeOf(before.revision?.body)?.remote?await verifyRemote(store,before):await verifyConnection(store,before);
    return send(res,200,{native:nativeOf(entry.revision?.body)});
  }

  async function disconnect(res: ServerResponse, id: string) {
    const entry=await needAgent(id); const native=nativeOf(entry.revision?.body);
    if(!native)throw new ApiError("not_found","This agent has no native connection.");
    await revokeLocal(id);
    const changed=await updateNative(store,entry,{...native,connected:false});
    if(native.remote)await new RemoteConnectors(store).disconnectTarget(native);
    return send(res,200,{native:nativeOf(changed.revision?.body)});
  }

  return {
    registerRemoteConnector, revokeRemoteConnector, connectorRequest,
    listConnectors, enroll, revoke, discover, connect, get, verify, disconnect,
  };
}
