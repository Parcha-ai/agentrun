import { lstat, mkdir } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join, relative, sep } from "node:path";
import type { AgentEntry } from "../agents-store.js";
import { ApiError } from "../errors.js";
import { homePath, hostOwnedOf, type OwnedReadAt } from "../home-path.js";
import { entryAt, listFiles, sendFile as sendWorkspaceFile, viewOf } from "../run-files.js";
import { FILE_LIST_CAP, listRunFiles as listRunFilesOverStore, readRunFile as readRunFileOverStore, type RunReadsDeps, type RunReadsStore } from "../run-reads-over-store.js";
import type { RunMoment } from "../run-view.js";
import { syncDir } from "../server-fs.js";
import { agentHomeFolder, isWorkspaceError, localWorkspace, type Workspace } from "../workspace/index.js";

/** Why a home's PUT or DELETE is 501 where `capabilities.home.writes` is false (workspace.ts writesHeld). */
const HOME_WRITES_OFF = "This server can't write a home's files safely here: a write needs /proc/self/fd, as on Linux, which this platform lacks. Reads and the list still work.";
/** Why a home's write or removal is refused when a link is on the way: the Workspace follows none. */
const LINK_REFUSED = "A link is on the way to this path, or is the file: this server follows none.";

interface FileRouteDeps {
  readonly data: string;
  readonly store: RunReadsStore;
  readonly runReadsDeps: RunReadsDeps;
  readonly homeWrites: boolean;
  ownedReadAt(id: string): OwnedReadAt;
  needRun(id: string): Promise<RunMoment>;
  needAgent(id: string): Promise<AgentEntry>;
  agentWrite<T>(id: string, work: () => Promise<T>): Promise<T>;
  bytesOf(req: IncomingMessage): Promise<Buffer>;
  send(res: ServerResponse, status: number, body: unknown): void;
}

export function fileRoutes({
  data, store, runReadsDeps, homeWrites, ownedReadAt, needRun, needAgent, agentWrite, bytesOf, send,
}: FileRouteDeps) {
  /** Agent `agentId`'s home as its Workspace (paths.ts agentHomeFolder): null while nothing was ever written to it. With
   *  `make`, its folder and each above it under the data directory are made (0700) where absent, each one made synced
   *  into its parent, so a write in it that is answered survives a crash of the machine. Never a link: a read finds no
   *  home there, and a write is refused. */
  async function homeWorkspace(agentId: string, make: boolean): Promise<Workspace | null> {
    const root = agentHomeFolder(data, agentId);
    if (make) {
      let dir = data;
      for (const part of relative(data, root).split(sep)) {
        dir = join(dir, part);
        if (await mkdir(dir, { mode: 0o700 }).then(() => true, (error: NodeJS.ErrnoException) => (error.code === "EEXIST" ? false : Promise.reject(error)))) await syncDir(dirname(dir));
      }
    }
    if ((await lstat(root).catch(() => null))?.isDirectory()) return localWorkspace(root);
    if (make) throw new ApiError("system_file_forbidden", LINK_REFUSED, { details: { reason: "link" } });
    return null;
  }

  /** A write to the home or a removal from it the Workspace refused, as its answer. */
  function homeRefusal(error: unknown): never {
    if (!isWorkspaceError(error)) throw error;
    if (error.code === "ESCAPE") throw new ApiError("system_file_forbidden", LINK_REFUSED, { details: { reason: "link" } });
    const denied = ["EACCES", "EPERM"].includes((error.cause as NodeJS.ErrnoException | undefined)?.code ?? "");
    if (denied) throw new ApiError("system_file_forbidden", "This server may not enter a directory on the way to this path.", { details: { reason: "unreadable" } });
    if (error.code === "REFUSED" || error.code === "EXISTS" || error.code === "NOT_FOUND") throw new ApiError("invalid_file_path", "the path names a directory, or runs through a file");
    throw error;
  }

  function writablePath(raw: string, id: string): string {
    if (!homeWrites) throw new ApiError("unsupported_here", HOME_WRITES_OFF);
    return homePath(raw, id, true);
  }

  async function listRunFiles(res: ServerResponse, url: URL, id: string) {
    await needRun(id);
    // A run's files through the server's read-only Workspace of its folder (serverRunWorkspace); a run with no folder
    // lists none, a withheld run refuses (403), as the base did (filesShown). Same shape and cap the file route answered.
    // With ?cut=run, each file's name under the run's cut too.
    return send(res, 200, await listRunFilesOverStore(store, id, runReadsDeps, url.searchParams.get("cut")));
  }

  // An archived agent's home is read and written as any other's: as its definition is.
  async function listHomeFiles(res: ServerResponse, id: string) {
    await needAgent(id);
    const home = await homeWorkspace(id, false);
    const { files, deep, owned } = home ? await listFiles(home, FILE_LIST_CAP, { owned: (name) => hostOwnedOf(name) !== undefined }) : { files: [], deep: false, owned: [] };
    // A host-owned path there is one entry by its name, and none of what is in it.
    const listed = [...files, ...owned.map((path) => ({ path, host_owned: true as const }))].sort((a, b) => a.path.localeCompare(b.path));
    return send(res, 200, { agent_id: id, files: listed.slice(0, FILE_LIST_CAP), complete: true, truncated: deep || listed.length > FILE_LIST_CAP });
  }

  async function readHomeFile(req: IncomingMessage, res: ServerResponse, url: URL, id: string, second: string | undefined) {
    await needAgent(id);
    const rel = homePath(second!, id, false, ownedReadAt(id));
    const home = await homeWorkspace(id, false);
    if (!home) throw new ApiError("not_found", "no such file");
    return sendWorkspaceFile(req, res, url, home, rel, "another user");
  }

  async function writeHomeFile(req: IncomingMessage, res: ServerResponse, id: string, second: string | undefined) {
    await needAgent(id);
    const rel = writablePath(second!, id);
    const bytes = await bytesOf(req);
    // Each write lands whole (the Workspace's write is atomic); of two at once, the last one wins.
    const written = await agentWrite(id, async () => {
      const home = await homeWorkspace(id, true);
      await home!.write(rel, bytes).catch(homeRefusal);
      return entryAt(home!, rel);
    });
    if (written?.kind !== "file") throw new ApiError("not_found", "no such file");
    return send(res, 200, viewOf(rel, written));
  }

  async function deleteHomeFile(res: ServerResponse, id: string, second: string | undefined) {
    await needAgent(id);
    const rel = writablePath(second!, id);
    // A remove is a write to the agent's home: in its delete turn (agentWrite), as a file's write is.
    await agentWrite(id, async () => {
      const home = await homeWorkspace(id, false);
      if (!home) throw new ApiError("not_found", "no such file");
      // A file alone: a folder is refused by the listing; a link (never listed) by the Workspace's remove (ESCAPE).
      if ((await entryAt(home, rel))?.kind === "dir") throw new ApiError("invalid_file_path", "the path names a directory, or runs through a file");
      await home.remove(rel).catch((error: unknown) => {
        if (isWorkspaceError(error, "NOT_FOUND")) throw new ApiError("not_found", "no such file");
        homeRefusal(error);
      });
    });
    res.writeHead(204, { "cache-control": "no-store", "x-content-type-options": "nosniff" });
    return void res.end();
  }

  async function readRunFile(req: IncomingMessage, res: ServerResponse, url: URL, id: string, second: string | undefined) {
    await needRun(id);
    // One of a run's files through the server's read-only Workspace, streamed as the file route streams it; a withheld
    // run refuses (403, as filesShown did), the path check and 404 words are the reader's own.
    return readRunFileOverStore(store, id, second!, req, res, url, runReadsDeps);
  }

  return { listRunFiles, listHomeFiles, readHomeFile, writeHomeFile, deleteHomeFile, readRunFile };
}
