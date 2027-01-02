// A run's Workspace as the runner's claim opens it, and what its end does. A claim opens it once, at its first use
// (openedAtUse; a runner's is its inputs, before the run's process starts), and every user of the claim holds that one
// Workspace; end() when the claim's loop ends, after the tools' own end.
//
// Mode 2: the run's folder on the claim's Archil disk (archil-claim.ts), at runKey, in the image the server's Archil
// settings name. The folder is made at the claim when it is not there yet; a folder that can't be made fails the claim
// in Archil's words, as everything the run does is in it. A disk that is out for a moment is tried again first
// (archil-again.ts firstWriteAgain). Its exec spill folder is swept when the run starts (what a
// killed exec, a crash, a failed cleanup or a lost earlier claim left) and again at its end. A cleanup that leaves spill
// files (onCleanupFailed), or a sweep that fails, goes to the run's log in words and never fails the run: the spill
// folder is beside the run's folder, each exec's files are its own, and the next sweep takes what is left.
// Every file the Mode 2 Workspace writes leaves the runner (to the disk, or to the computer that mounts it), so it is cut
// of every value the claim's redactor holds first (held-files.ts): text cut in place, a file that is not text and holds a
// value refused, and so is a path that holds one. A run's own process's Workspace crosses to its runner's, which cuts.
// Mode 1: the run's local folder (runFolder). Its end does nothing here; the tools' end clears what they keep in it.
// A pane's claim (runner/pane-loop.ts, EXPERIMENTAL) opens its agent's workspace instead (`folder: "agent"`:
// agentWorkspaceKey, agentWorkspaceFolder): the same steps on that folder, its spill folder beside it.
import { lstat } from "node:fs/promises";
import { type ArchilClaim, HELD_ARCHIL } from "./archil-claim.js";
import { archilWorkspace } from "./archil.js";
import { type FirstWrite, firstWriteAgain } from "./archil-again.js";
import type { AttachableComputer, MountCheck } from "./attach.js";
import { heldFilesWorkspace } from "./held-files.js";
import { localWorkspace, makeFolderUnder } from "./local.js";
import { refuseLinkedFolders } from "./folder-links.js";
import { agentFolder, agentKey, agentWorkspaceFolder, agentWorkspaceKey, runFolder, runKey, SERVER_FOLDER } from "./paths.js";
import { type Mounts, mountedKey, placesAlone, placesBy, type RunPlaces } from "./run-places.js";
import { type Workspace, WorkspaceError } from "./workspace.js";
import type { Redact } from "../runner/redact.js";

const noMountCredential = async (): Promise<never> => {
  throw new WorkspaceError("REFUSED", "a run's own process never holds its disk's mount credential: its runner mints it for the computer that mounts the run's folder");
};

/** `workspace` as a runner hands it to a run's own process (held.ts archil): with no mount credential. Archil's mount
 *  tokens reach the whole disk (a token user names no folder, and a mount names its folder on the client's side), so a
 *  token in the run's hands would mount every other run's folder on that disk. The runner mints it for the computer that
 *  mounts the run's folder, whose root helper alone takes it; this Workspace's mountSpec, and that of any Workspace its
 *  attach answers, is refused, and nothing is minted. Every other call is the Workspace's own, on its own receiver: its
 *  file calls, execs and attach need no token. */
export function mountRefused(workspace: Workspace): Workspace {
  return new Proxy(workspace, {
    get: (target, key) => {
      if (key === "mountSpec") return noMountCredential;
      if (key === "attach") return async (computer: AttachableComputer, check: MountCheck) => mountRefused(await target.attach(computer, check));
      const member: unknown = Reflect.get(target, key, target);
      return typeof member === "function" ? member.bind(target) : member;
    },
  });
}

export type RunWorkspaceOptions = {
  readonly agentId: string;
  readonly runId: string;
  /** The run's log: what the run's Workspace has to say that is not a failure of the run. */
  readonly log: (message: string) => void;
  /** Which folder the Workspace is over: the run's own (`run`, the default), or its agent's workspace (`agent`), which
   *  a pane mounts. */
  readonly folder?: "run" | "agent";
  /** EXPERIMENTAL. The agent's workspace is on its workspace's disk (pane-folder.ts): a computer's mount has the disk's desk/
   *  and repos/ read-only at /ws beside it. Mode 2 and `agent` alone. */
  readonly view?: boolean;
  /** The run works on its agent's one folder (run-launch.ts oneFileSystem): a computer that mounts mounts that one, the
   *  run's own inside it. */
  readonly mounts?: Mounts;
  /** The same on an Archil disk: a computer that copies has a copy of that folder, the run's own inside it. */
  readonly copies?: true;
  /** With mounts "workspace" in Mode 2, asked once: whether this claim's computer mounts the agent's folder alone. */
  readonly alone?: () => Promise<boolean>;
} & (
  | { readonly mode: 1; /** The data directory. */ readonly data: string }
  | {
    readonly mode: 2;
    /** The claim's Archil step. Its token() is the run's mount credential, minted per run from the account key when a
     *  computer's mount asks for it (once, and removed by its revoke()). No disk token is kept. */
    readonly archil?: ArchilClaim;
    /** The claim's redactor (the runner's held one): what the Workspace writes is cut of every value it holds, at each
     *  write, so a value the claim opens later is cut from then on (held-files.ts). Required: a Mode 2 Workspace opened
     *  without one is refused. */
    readonly redact: Redact;
    /** How the folder's making is tried again on a disk that is out (default FIRST_WRITE), and the claim's signal. */
    readonly firstWrite?: FirstWrite;
  }
);

export interface RunWorkspace {
  readonly workspace: Workspace;
  /** Where the run's files are in a computer that mounts its agent's one folder (RunWorkspaceOptions.mounts, copies). */
  readonly places?: RunPlaces;
  /** A computer of this claim's mounts the disk itself, shared: all of it, or the agent's folder alone. */
  readonly wholeDisk?: "whole" | "alone";
  /** Mode 2: this open made the run's folder (none was there), so nothing is in it yet and placeRunInputs looks for
   *  nothing there. Absent when the folder was there (a resumed or retried claim) and in Mode 1, whose reads are local. */
  readonly rootMade?: true;
  /** Mode 1: the run's folder was on this machine already, as an earlier claim here left it. Absent when this open made it
   *  (a run's first claim, or a run taken over from a runner on another machine) and in Mode 2. */
  readonly folderFound?: true;
  /** What the run's end does to its Workspace: Mode 2 sweeps the exec spill folder. Once; later calls do nothing. */
  end(): Promise<void>;
}

/** A run's Workspace opened at its first use, by `open`, once for every use, and let go by `end`, which a claim
 *  registers when it makes this, so an open still running at its release is ended too. After `end` a use is refused
 *  (UNAVAILABLE) and opens nothing, and a use whose open finishes after it gets nothing to write to. An open that failed
 *  fails the uses waiting on it, is tried again at the next use, and leaves nothing to end. `end` runs once. */
export function openedAtUse(open: () => Promise<RunWorkspace>): { workspace(): Promise<Workspace>; end(): Promise<void> } {
  let closed = false;
  let opened: Promise<RunWorkspace> | undefined;
  let ended: Promise<void> | undefined;
  const refused = () => new WorkspaceError("UNAVAILABLE", "The run's claim has let its Workspace go.");
  return {
    workspace: () => {
      if (closed) return Promise.reject(refused());
      const opening = (opened ??= open().catch((error: unknown) => {
        if (opened === opening) opened = undefined;
        throw error;
      }));
      return opening.then((ws) => {
        if (closed) throw refused();
        return ws.workspace;
      });
    },
    end: () => (ended ??= (async () => {
      closed = true;
      const ws = await opened?.catch(() => undefined);
      await ws?.end();
    })()),
  };
}

/** The Workspace of run `runId` of agent `agentId` for this claim: Mode 2's spill folder swept first. */
export async function openRunWorkspace(options: RunWorkspaceOptions): Promise<RunWorkspace> {
  const { agentId, runId, log, mounts, copies } = options;
  if ((mounts || copies) && options.folder === "agent") throw new TypeError("a run on its agent's one folder has a folder of its own in it");
  let places = placesBy(agentId, runId, { ...(mounts ? { mounts } : {}), ...(copies ? { copies } : {}) });
  if (options.mode === 1) {
    if (options.view) throw new TypeError("a workspace disk's view is on Archil: Mode 2 alone");
    // The run's folder, made here at the claim (the server's start made it before the per-run process ran): a fresh run has
    // none yet, and its Workspace, its tools and its first turn all open over it. Recursive and private, left as it is when
    // it is already there (a resumed claim).
    const folder = options.folder === "agent" ? agentWorkspaceFolder(options.data, agentId) : runFolder(options.data, agentId, runId);
    await refuseLinkedFolders(options.data, folder);
    // Every workspace's agents are under one folder of this machine, so a computer here is never given more than its agent's.
    if (mounts === "workspace") throw new TypeError("a folder of this server's own is mounted for one agent alone");
    const found = await lstat(folder).then(() => true, () => false);
    await makeFolderUnder(options.data, folder);
    return { workspace: localWorkspace(folder, { under: options.data, ...(places ? { mounts: { folder: agentFolder(options.data, agentId), places } } : {}) }), ...(places ? { places } : {}), ...(found ? { folderFound: true as const } : {}), end: async () => {} };
  }
  const claim = options.archil;
  if (claim === undefined) throw new TypeError("a Mode 2 run's Workspace is opened with its claim's Archil claim (archilClaim)");
  // A run's own process: the folder its runner opened on the disk (archil-claim.ts archilWhereHeld).
  const heldThere = HELD_ARCHIL.get(claim);
  if (heldThere && options.folder === "agent") throw new TypeError("an agent's workspace is opened by its runner, never in a run's own process");
  if (heldThere) return { workspace: heldThere, ...(places ? { places } : {}), end: async () => {} };
  const redact = options.redact;
  if (typeof redact !== "function") throw new TypeError("a Mode 2 run's Workspace is opened with its claim's redactor (redact), so what it writes to the disk is cut of the runner's secrets");
  const say = (message: string): void => {
    try { log(message); } catch { /* the caller's log */ }
  };
  if (options.view && options.folder !== "agent") throw new TypeError("a workspace disk's view goes with an agent's workspace alone");
  // The whole disk, or for this claim the agent's folder alone, at the same paths either way.
  const wholeDisk = mounts === "workspace" ? ((await options.alone?.()) ? "alone" as const : "whole" as const) : undefined;
  if (wholeDisk === "alone") places = placesAlone(places!);
  const shared = wholeDisk && { cwd: agentKey(agentId), ...(wholeDisk === "alone" ? { alone: true as const } : { hidden: [SERVER_FOLDER] }) };
  const workspace = archilWorkspace(claim.disk, options.folder === "agent" ? agentWorkspaceKey(agentId) : runKey(agentId, runId), {
    serverFiles: claim.serverFiles === true,
    ...(options.view ? { view: true } : {}),
    ...(mounts && places ? { mounts: { key: mountedKey(agentId, mounts), places, ...(shared ? { shared } : {}) } } : {}),
    ...(copies && places ? { copies: { key: agentKey(agentId), runId, places } } : {}),
    ...(claim.image === undefined ? {} : { image: claim.image }),
    onCleanupFailed: say,
    // Archil's own words, when a call on the run's folder fails, to the runner's log under the run; the run reads serve's.
    tell: { runId, log: say },
    // A computer's mount of the run's folder: the disk's region, and the run's minted mount credential when a mount asks.
    region: claim.region,
    // The claim's own mint (archil-claim.ts token(), revoked by its revoke()).
    ...(typeof claim.token === "function" ? { mountToken: () => claim.token() } : {}),
    // The view's own: a read-only disk user (archil-claim.ts viewToken), never the run's token.
    ...(options.view && typeof claim.viewToken === "function" ? { viewToken: () => claim.viewToken() } : {}),
  });
  const sweep = async (when: "start" | "end"): Promise<void> => {
    try {
      await workspace.sweep();
    } catch (error) {
      say(`the run's exec spill folder could not be swept at the run's ${when} (the next sweep takes what is left): ${(error as Error)?.message ?? error}`);
    }
  };
  // The spill folder (beside the run's folder, never in it) swept beside the folder's check: neither reads what the other
  // does. On a fresh folder too: the run's folder can be gone where its spill folder is not.
  const swept = sweep("start");
  // The run's folder on the disk (its run key), ensured at the claim as Mode 1's is: a fresh run has none yet. One already
  // there (a later claim's, its kept computer perhaps holding it) is left as it is.
  const made = await firstWriteAgain(() => workspace.ensureRoot(), options.firstWrite).catch(async (error: WorkspaceError) => {
    await swept;
    throw new WorkspaceError(error.code, `the run's folder on its Archil disk could not be made: ${error.message}`, { cause: error, words: error.words });
  });
  await swept;
  const cut = heldFilesWorkspace(workspace, redact, undefined, say);
  let ended: Promise<void> | undefined;
  return { workspace: cut, ...(places ? { places } : {}), ...(wholeDisk ? { wholeDisk } : {}), ...(made ? { rootMade: true as const } : {}), end: () => (ended ??= sweep("end")) };
}
