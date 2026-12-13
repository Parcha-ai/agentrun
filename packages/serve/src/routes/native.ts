import type { IncomingMessage, ServerResponse } from "node:http";
import { type AgentEntry, agentView } from "../agents-store.js";
import { ApiError } from "../errors.js";
import { nativeOf } from "../native/binding.js";
import { connectNative, updateNative, verifyConnection } from "../native/connection.js";
import { discoverNative } from "../native/discovery.js";
import { nativeEnvironment } from "../native/environment.js";
import { RemoteConnectors, verifyRemote } from "../native/remote.js";
import { isNativeRuntime } from "../native/runtimes.js";
import type { Store } from "../store/index.js";
import type { Json } from "../validate.js";

interface NativeDeps {
  readonly store: Store;
  bodyOf(req: IncomingMessage): Promise<Json>;
  send(res: ServerResponse, status: number, body: unknown): void;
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
  store, bodyOf, send, needAgent, linkOrigin, agentExtra, servesOthers,
  mayCapture, grantLocal, grantSync, revokeLocal, sweepLocalSources,
}: NativeDeps) {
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

  return { listConnectors, enroll, revoke, discover, connect, get, verify, disconnect };
}
