import type { IncomingMessage, ServerResponse } from "node:http";
import { type AgentEntry, agentView } from "../agents-store.js";
import { BODY_FIELDS } from "../body-fields.js";
import { ApiError } from "../errors.js";
import type { SourceSnapshotTool } from "../native/source-snapshot-types.js";
import { SourcePreparationError } from "../source-sync/prepare.js";
import type { SourceSync, SourceSyncOptions } from "../source-sync/registry.js";
import type { sourceService } from "../source-sync/service.js";
import { SnapshotError } from "../source-sync/snapshots.js";
import { sourceSyncOf } from "../source-sync/types.js";
import type { Json } from "../validate.js";

interface SourceSyncDeps {
  readonly sources: {
    status: ReturnType<typeof sourceService>["status"];
    sync: Pick<SourceSync, "get" | "setEnabled" | "move" | "useSource"> & {
      readonly options: Pick<SourceSyncOptions, "read">;
    };
  };
  bodyOf(req: IncomingMessage): Promise<Json>;
  needAgent(id: string): Promise<AgentEntry>;
  agentWrite<T>(id: string, work: () => Promise<T>): Promise<T>;
  agentExtra(entry: AgentEntry): Promise<Parameters<typeof agentView>[2]>;
  linkOrigin(req: IncomingMessage): string;
  send(res: ServerResponse, status: number, body: unknown): void;
  reconcileProjectCheckpoints(id: string): Promise<unknown>;
  acknowledgeProjects(id: string, receipts: unknown): Promise<void>;
  bindSourceTool(id: string, requirement: SourceSnapshotTool, server: string): Promise<void>;
}

function rethrowSourceError(error: unknown): never {
  if (error instanceof SourcePreparationError || error instanceof SnapshotError) throw new ApiError("agent_not_runnable", error.message);
  throw error;
}

export function sourceSyncRoutes({
  sources, bodyOf, needAgent, agentWrite, agentExtra, linkOrigin, send,
  reconcileProjectCheckpoints, acknowledgeProjects, bindSourceTool,
}: SourceSyncDeps) {
  async function getSourceSync(res: ServerResponse, id: string) {
    return send(res, 200, await sources.status(id));
  }

  async function reviewSourceProject(req: IncomingMessage, res: ServerResponse, id: string) {
    const body = await bodyOf(req), entry = await needAgent(id);
    if (!sourceSyncOf(entry.revision?.body)) throw new ApiError("input_invalid", "This agent has no moved project to review.");
    if (Object.keys(body).length !== 1 || !Object.hasOwn(body, "receipts")) throw new ApiError("input_invalid", "Choose the unresolved run receipts you reviewed.");
    await reconcileProjectCheckpoints(id);
    await acknowledgeProjects(id, body.receipts);
    return send(res, 200, await sources.status(id));
  }

  async function setSourceSync(req: IncomingMessage, res: ServerResponse, id: string) {
    const body = await bodyOf(req);
    if (Object.keys(body).length !== 1 || typeof body.enabled !== "boolean") throw new ApiError("input_invalid", "Set enabled to true or false.");
    await sources.sync.setEnabled(id, body.enabled);
    return send(res, 200, await sources.status(id));
  }

  async function moveSourceAgent(req: IncomingMessage, res: ServerResponse, id: string) {
    const body = await bodyOf(req);
    if (Object.keys(body).length) throw new ApiError("input_invalid", "Move takes an empty object and uses the latest complete synchronized setup.");
    try {
      const entry = await agentWrite(id, () => sources.sync.move(id));
      return send(res, 200, { agent: agentView(entry, linkOrigin(req), await agentExtra(entry)), source: await sources.status(id) });
    } catch (error) {
      rethrowSourceError(error);
    }
  }

  async function resolveSourceSync(req: IncomingMessage, res: ServerResponse, id: string) {
    const body = await bodyOf(req);
    if (Object.keys(body).some(key => !(BODY_FIELDS.resolveSourceSync as readonly string[]).includes(key)) || typeof body.revision !== "string" || typeof body.snapshot !== "string") throw new ApiError("input_invalid", "Choose the source snapshot and current agent revision you reviewed.");
    try {
      const entry = await agentWrite(id, () => sources.sync.useSource(id, { revision: body.revision as string, snapshot: body.snapshot as string }));
      return send(res, 200, { agent: agentView(entry, linkOrigin(req), await agentExtra(entry)), source: await sources.status(id) });
    } catch (error) {
      rethrowSourceError(error);
    }
  }

  async function bindTool(req: IncomingMessage, res: ServerResponse, id: string) {
    const body = await bodyOf(req), record = await sources.sync.get(id);
    if (Object.keys(body).some(key => !["tool", "server"].includes(key)) || typeof body.tool !== "string" || typeof body.server !== "string") throw new ApiError("input_invalid", "Choose a source tool and its destination connection.");
    if (!record?.snapshot) throw new ApiError("agent_not_runnable", "Sync the complete setup before choosing its tool connections.");
    const snapshot = await sources.sync.options.read(id, record.snapshot), requirement = snapshot.configuration.tools.find(tool => tool.name === body.tool);
    if (!requirement) throw new ApiError("input_invalid", "Choose a tool required by this source setup.");
    await bindSourceTool(id, requirement, body.server);
    return send(res, 200, await sources.status(id));
  }

  return { getSourceSync, reviewSourceProject, setSourceSync, moveSourceAgent, resolveSourceSync, bindTool };
}
