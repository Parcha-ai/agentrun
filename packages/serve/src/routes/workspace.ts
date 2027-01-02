import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { abortOnClose, send } from "../http-reply.js";
import { type AgentEntry, ownedElsewhere } from "../agents-store.js";
import { archilRoute, type ArchilRoutes, liveRunsOnDisk } from "../archil-routes.js";
import { BODY_FIELDS } from "../body-fields.js";
import { ApiError, invalid } from "../errors.js";
import { entryAt, FILE_LIST_CAP, fileListOf, listFiles, sendFile as sendWorkspaceFile, viewOf } from "../run-files.js";
import type { Store } from "../store/index.js";
import { CONTENT_PIECE, type Spooled } from "../uploads.js";
import { type Json, unknownFields } from "../validate.js";
import { diskFilePath, LISTED_BY_DEFAULT } from "../workspace-disk-files.js";
import { workspaceNow } from "../workspace-scope.js";
import { isWorkspaceError, type Workspace } from "../workspace/index.js";
import { leftToPerson } from "../workspace/computer-kept.js";
import { runKey } from "../workspace/paths.js";

interface WorkspaceRouteDeps {
  readonly archil: ArchilRoutes;
  readonly store: Pick<Store, "runs" | "agents" | "settings" | "sealedKeys">;
  needAgent(id: string): Promise<AgentEntry>;
  listAgents(options: { archived: boolean | "any" }): Promise<AgentEntry[]>;
  boxesAgain(): Promise<void>;
  jsonBody(req: IncomingMessage): boolean;
  bodyOf(req: IncomingMessage): Promise<Json>;
  /** A raw body taken to a temp file, as an upload's is (Uploads.spool). */
  takeBody(req: IncomingMessage): Promise<Spooled>;
  /** The server's own token, sent for no person (server.ts byHost). */
  byHost(req: IncomingMessage): boolean;
}

const IMPORT_SCOPED_ONLY = "An import takes this server's own token, sent in a workspace (AgentRun-Workspace) and for no person (no AgentRun-Caller).";

function writablePath(first: string, verb: "written" | "removed") {
  const rel = diskFilePath(first, true, { verb });
  return { rel, cut: rel.indexOf("/") };
}

const FOLDER_BEING_SAVED = "This run's files are being saved right now. Try again in a minute.";

/** Whether file `path` on the disk is `size` bytes of this SHA-256, read a piece at a time. */
async function diskHolds(disk: Pick<Workspace, "read">, path: string, size: number, sha256: string): Promise<boolean> {
  const hash = createHash("sha256");
  let offset = 0;
  while (offset <= size) {
    // One byte past the end, so a longer file shows.
    const piece = await disk.read(path, { offset, length: Math.min(CONTENT_PIECE, size + 1 - offset) });
    if (piece.length === 0) break;
    hash.update(piece);
    offset += piece.length;
  }
  return offset === size && hash.digest("hex") === sha256;
}
export function workspaceRoutes({
  archil, store, needAgent, listAgents, boxesAgain, jsonBody, bodyOf, takeBody, byHost,
}: WorkspaceRouteDeps) {
  async function agentDisk(req: IncomingMessage, res: ServerResponse, name: "getAgentArchil" | "deleteAgentArchil", id: string) {
    // The agent's Archil disk (archil-routes.ts): its rules are the handler's; the dispatch reads the agent (archived, or
    // managed by its source) and how to count the live runs on a disk.
    const entry = await needAgent(id);
    const signal = abortOnClose(req).signal;
    const agent = { id, archived: entry.agent.archivedAt != null, external: ownedElsewhere(entry.agent), liveOn: (diskId: string) => liveRunsOnDisk(store.runs, id, diskId) };
    return send(res, 200, await archilRoute(archil, name, { agent, signal }), { "cache-control": "no-store" });
  }

  async function settings(req: IncomingMessage, res: ServerResponse, name: "getWorkspaceArchil" | "putWorkspaceArchil" | "deleteWorkspaceArchil" | "testWorkspaceArchil") {
    // The owner's Archil settings, Mode 2 on and off (archil-routes.ts): the rules are the handler's.
    const body = name === "putWorkspaceArchil" ? await bodyOf(req) : undefined;
    const signal = abortOnClose(req).signal;
    // Archil's settings saved or turned off read the boxes again before the answer (boxesAgain): Archil's box needs its
    // account key and its region.
    const answer = await archilRoute(archil, name, { ...(body !== undefined ? { body } : {}), signal }).finally(() => (name === "putWorkspaceArchil" || name === "deleteWorkspaceArchil" ? boxesAgain() : undefined));
    return send(res, 200, answer, { "cache-control": "no-store" });
  }

  async function workspaceDisk(req: IncomingMessage, res: ServerResponse, name: "getWorkspaceDisk" | "ensureWorkspaceDisk" | "deleteWorkspaceDisk") {
    // The request's workspace's own disk (archil-routes.ts, workspace/workspace-disk.ts): the rules are the handler's;
    // the dispatch names the workspace (none for a request with no header) and its agents, unarchived ones, each of
    // which gets its folder. A request with no workspace lays out the agents that are in none. A delete asks for `all`,
    // archived agents too, in one read: one unarchived between two would be in neither.
    const workspace = workspaceNow() ?? null;
    const signal = abortOnClose(req).signal;
    const agentsOf = async (all = false): Promise<string[]> => {
      const ids: string[] = [];
      for (const entry of await listAgents({ archived: all ? "any" : false })) if (workspace !== null || ((await store.agents.workspace(entry.agent.id)) ?? null) === null) ids.push(entry.agent.id);
      return ids;
    };
    return send(res, 200, await archilRoute(archil, name, { workspace: { name: workspace, agents: agentsOf }, signal }), { "cache-control": "no-store" });
  }

  async function listFilesOnDisk(res: ServerResponse, url: URL) {
    // The workspace disk's files (workspace-disk-files.ts): desk/ and agents/ by default, or the folder `under` names
    // (another pane's wt/<pane>, say), walked as an agent's home is, up to FILE_LIST_CAP files. Each root is sorted
    // on its own and they keep their order, desk/ first: one sort over both put agents/ first, so a disk with
    // FILE_LIST_CAP agent files listed no desk/ file at all, desk/AGENTS.md included.
    const under = url.searchParams.get("under");
    const roots = under === null ? [...LISTED_BY_DEFAULT] : [diskFilePath(under.replace(/\/+$/, ""), false, { decoded: true })];
    const folder = await archil.workspaceDiskFiles(workspaceNow() ?? null);
    const files: { path: string }[] = [];
    let deep = false;
    for (const root of roots) {
      const walked = await listFiles(folder(root), FILE_LIST_CAP);
      files.push(...walked.files.map((file) => ({ ...file, path: `${root}/${file.path}` })).sort((a, b) => a.path.localeCompare(b.path)));
      deep ||= walked.deep;
    }
    // `complete` is the run-files lists' (false while a backend still syncs a run's files); this disk is read as it
    // is now, so it is true. Where the list stopped is `truncated`'s.
    return send(res, 200, fileListOf(files, deep), { "cache-control": "no-store" });
  }

  async function readFile(req: IncomingMessage, res: ServerResponse, url: URL, first: string) {
    // A Workspace over the path's first folder (an Archil workspace's root is a folder, never the disk's root): a file
    // at the root itself is none, since the root holds its folders only.
    const rel = diskFilePath(first, false);
    const cut = rel.indexOf("/");
    if (cut < 0) throw new ApiError("not_found", "no such file");
    const folder = await archil.workspaceDiskFiles(workspaceNow() ?? null);
    return sendWorkspaceFile(req, res, url, folder(rel.slice(0, cut)), rel.slice(cut + 1), "a pane");
  }

  async function changedByPerson(rel: string) {
    const [, folder, runId, path] = /^(agents\/[^/]+\/runs\/([^/]+)\/work)\/(.+)$/s.exec(rel) ?? [];
    if (!runId || !path) return;
    const run = await store.runs.get(runId);
    if (!run || runKey(run.agentId, runId) !== folder || ((await store.runs.workspace(runId)) ?? null) !== (workspaceNow() ?? null)) return;
    const finish = await leftToPerson(store, run, path);
    if (finish === "kept") throw new ApiError("home_busy", "You can change this file once the run continues or its computer is no longer kept.");
    if (finish === "saving") throw new ApiError("home_busy", FOLDER_BEING_SAVED);
    return finish === "free" ? undefined : finish;
  }
  async function writeFile(req: IncomingMessage, res: ServerResponse, first: string) {
    // Under desk/ and agents/<agent>/ alone (workspace-disk-files.ts); each write lands whole, and of two at once the
    // last one wins.
    // A workspace with no disk is 404 before the path's rules are said, as a read's is.
    const folder = await archil.workspaceDiskFiles(workspaceNow() ?? null);
    await folder.checkWrite();
    const { rel, cut } = writablePath(first, "written");
    const disk = folder(rel.slice(0, cut));
    // The raw body is the file, taken to a temp file first, so nothing reaches the disk from one that breaks off or is too
    // large; a JSON body is {content}, its text as UTF-8 (the console's, whose writes are JSON).
    let text: Buffer | undefined, taken: Spooled | undefined;
    if (jsonBody(req)) {
      const body = await bodyOf(req);
      const issues = unknownFields(body, BODY_FIELDS.writeWorkspaceDiskFile);
      if (typeof (body as { content?: unknown } | null)?.content !== "string") issues.push({ field: "content", reason: "missing", message: "a JSON body is { content }: the file's text" });
      if (issues.length) throw invalid(issues);
      text = Buffer.from((body as { content: string }).content, "utf8");
    } else taken = await takeBody(req);
    const path = rel.slice(cut + 1);
    try {
      await folder.checkWrite();
      const finish = await changedByPerson(rel);
      const put = async () => {
        if (!taken) return disk.write(path, text!);
        const chunks = createReadStream(taken.temp);
        // Closed here: a disk that stops taking it leaves it half read.
        await disk.writeStream(path, taken.size, chunks).finally(() => chunks.destroy());
      };
      await put().catch(async (error: unknown) => {
        if (finish) {
          const size = taken?.size ?? text!.length, sha256 = taken?.sha256 ?? createHash("sha256").update(text!).digest("hex");
          await diskHolds(disk, path, size, sha256).then(finish, (e) => isWorkspaceError(e, "NOT_FOUND") && finish(false));
        }
        throw new ApiError("upstream_failed", `The workspace's disk did not take ${rel}: ${String((error as Error)?.message ?? error).slice(0, 300)}`);
      });
      await finish?.(true);
    } finally {
      await taken?.discard();
    }
    const written = await entryAt(disk, rel.slice(cut + 1)).catch((error: unknown) => {
      throw new ApiError("upstream_failed", `The workspace's disk took ${rel} but could not be read back: ${String((error as Error)?.message ?? error).slice(0, 300)}`);
    });
    if (written?.kind !== "file") throw new ApiError("not_found", "no such file");
    return send(res, 200, viewOf(rel, written), { "cache-control": "no-store" });
  }

  async function deleteFile(res: ServerResponse, first: string) {
    // A file under desk/ or agents/<agent>/ alone, by the write's rules (workspace-disk-files.ts), and a workspace with no
    // disk is 404 before them, as a write's is. A file alone: a folder is 400, as an agent's home file's delete says.
    const folder = await archil.workspaceDiskFiles(workspaceNow() ?? null);
    await folder.checkWrite();
    const { rel, cut } = writablePath(first, "removed");
    const disk = folder(rel.slice(0, cut));
    // The disk's listing is a call to it as much as the remove is: a failure of either is 424, in words.
    const entry = await entryAt(disk, rel.slice(cut + 1)).catch((error: unknown) => {
      throw new ApiError("upstream_failed", `The workspace's disk could not be read at ${rel}: ${String((error as Error)?.message ?? error).slice(0, 300)}`);
    });
    if (entry?.kind === "dir") throw new ApiError("invalid_file_path", `${rel} is a folder: name a file in it`);
    if (entry === undefined) throw new ApiError("not_found", "no such file");
    await folder.checkWrite();
    const finish = await changedByPerson(rel);
    await disk.remove(rel.slice(cut + 1)).catch(async (error: unknown) => {
      if (finish) await disk.read(rel.slice(cut + 1), { length: 1 }).then(() => finish(false), e => isWorkspaceError(e, "NOT_FOUND") && finish("removed"));
      if (isWorkspaceError(error, "NOT_FOUND")) throw new ApiError("not_found", "no such file");
      throw new ApiError("upstream_failed", `The workspace's disk did not remove ${rel}: ${String((error as Error)?.message ?? error).slice(0, 300)}`);
    });
    await finish?.("removed");
    res.writeHead(204, { "cache-control": "no-store", "x-content-type-options": "nosniff" });
    return void res.end();
  }

  async function importFolder(req: IncomingMessage, res: ServerResponse, operation: "importWorkspaceDiskFolder" | "switchWorkspaceDiskRuns") {
    // An agent's folder from another disk onto the workspace's own (archil-routes.ts importAgentFolder): the server's
    // own token in a workspace alone, since the disk read from is named by the request. A key made in the console, a
    // session, or a request for a person or in no workspace is refused before the body is read.
    const workspace = workspaceNow();
    if (!byHost(req) || workspace === undefined) throw new ApiError("forbidden", IMPORT_SCOPED_ONLY);
    const body = await bodyOf(req);
    const act = operation === "switchWorkspaceDiskRuns" ? archil.switchRuns : archil.importAgentFolder;
    return send(res, 200, await act(workspace, body), { "cache-control": "no-store" });
  }

  return { agentDisk, settings, workspaceDisk, listFilesOnDisk, readFile, writeFile, deleteFile, importFolder };
}
