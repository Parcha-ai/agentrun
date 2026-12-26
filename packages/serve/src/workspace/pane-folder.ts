// EXPERIMENTAL: a pane on its workspace's disk (workspace-disk.ts). A pane of an agent whose workspace has a disk (made
// and available: not pending) keeps its work there, not on the agent's own disk: the agent's workspace on that disk,
// agents/<agent>/workspace (paths.ts agentWorkspaceKey, beside the agent's AGENTS.md), mounted at /workspace, exclusive,
// by the image's root helper as on the agent's own disk; and the disk's desk/ and repos/ read-only at /ws beside it
// (mount-archil.ts VIEW). No pane reads or writes another agent's folder, or any run's files (agents/<agent>/runs/).
//
// That folder is never forced there. Found held, it is handed over by the server alone (folder-takeover.ts): only when
// Archil lists every delegation on it as orphaned and the provider lists no other box recording a mount of it. A box the
// claim's create has just released (a lower epoch of the same run) leaves a hold Archil marks orphaned within seconds, so
// a hold read live is read again for a while before the pane is refused.
import type { ArchilTakeOver } from "@parcha/agentrun-computer";
import { archilPlacement } from "../archil-settings.js";
import { heldStrings } from "../redact/secrets.js";
import type { KeyEnv } from "../key-meta.js";
import type { Agents, Runs, Settings } from "../store/index.js";
import type { ArchilClaim } from "./archil-claim.js";
import { FolderHeld } from "./folder-takeover.js";
import type { ArchilDisk } from "./archil-disk.js";
import { agentFolderKey, type WorkspaceDisk, workspaceDiskOf } from "./workspace-disk.js";

/** The disk run `runId` of agent `agentId` keeps its pane on: its workspace's (the run's own, else its agent's), when that
 *  workspace has one made and available; undefined otherwise (the pane stays on the agent's own disk). */
export async function paneDiskOf(store: { readonly settings: Pick<Settings, "get">; readonly runs: Pick<Runs, "workspace">; readonly agents: Pick<Agents, "workspace"> }, runId: string, agentId: string, defaultRegion: string, placement = false): Promise<WorkspaceDisk | undefined> {
  const workspace = (await store.runs.workspace(runId)) ?? (await store.agents.workspace(agentId)) ?? null;
  const disk = await workspaceDiskOf(store, workspace, defaultRegion, placement);
  return disk?.pending ? undefined : disk;
}

/** In Mode 2, an explicit placement requires a ready workspace disk. Check at admission and at the claim,
 *  before an agent disk can be chosen or created in its place. */
export function panePlacementRefusal(disk: WorkspaceDisk | undefined, env: KeyEnv = {}): string | undefined {
  if (disk && !disk.pending) return undefined;
  const region = archilPlacement(env).workspace;
  if (region) return `This pane needs a ready workspace disk (placement ${region}). Run POST /v2/workspace/disk and wait for it to become available before starting the pane.`;
  return undefined;
}

/** Why a pane whose launch names Archil disk `named` (archil_disk) is refused where its workspace keeps its panes on disk
 *  `workspaceDisk`: a pane runs on its workspace's disk, so it is never moved there silently, and never kept off it. Said
 *  at its start (runs-over-store.ts) and again at its claim (runner/pane-loop.ts), for a disk the workspace made between. */
export function paneDiskRefusal(named: string, workspaceDisk: string): string {
  return `This pane names Archil disk ${named} (archil_disk), and its workspace keeps every pane on the workspace's disk ${workspaceDisk}, with each agent's workspace there and the shared folders at /ws. Start the pane without archil_disk; a run that is no pane can still name ${named}.`;
}

export interface PaneTakeOverOptions {
  readonly signal?: AbortSignal;
  /** How long a hold read live is read again before the pane is refused (default 20 s). */
  readonly waitMs?: number;
  /** Between reads (default 2 s). */
  readonly everyMs?: number;
  /** The wait between reads (a test's own). */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const pause = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      resolve();
    }, ms);
    const stop = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", stop, { once: true });
  });

/** The takeover a pane's mount asks for (CreateContext.archilTakeOver), on `claim`'s disk with its key: ok once the
 *  folder is free or a dead box's hold on it is revoked; refused in words otherwise, nothing revoked. */
export function paneTakeOver(claim: Pick<ArchilClaim, "takeOverFolder">, options: PaneTakeOverOptions = {}): ArchilTakeOver {
  const { signal, waitMs = 20_000, everyMs = 2_000, sleep = pause } = options;
  return async ({ folder, boxGone }) => {
    if (claim.takeOverFolder === undefined) return { ok: false, error: { code: "refused", message: "this claim's disk takes no folder over" } };
    const until = Date.now() + waitMs;
    for (;;) {
      try {
        await claim.takeOverFolder(folder, boxGone, signal);
        return { ok: true, value: undefined };
      } catch (error) {
        if (error instanceof FolderHeld && error.live && Date.now() < until && !signal?.aborted) {
          await sleep(everyMs, signal).catch(() => undefined);
          continue;
        }
        return { ok: false, error: { code: "refused", message: error instanceof Error ? error.message : String(error) } };
      }
    }
  };
}

/** The most of one instruction file read into a pane's instructions. */
export const LAYER_BYTES = 64 * 1024;

/** A cut that can list the values it cuts (runner/redact.ts Redact `offered`). */
type LayerCut = ((text: string) => string) & { readonly offered?: () => readonly string[] };

const SPACE = /\s/;

/** Where the tail of `text` starts that is the head of one of `values`, as written, JSON-escaped or base64 encoded,
 *  whitespace in either aside; text.length when none. A head counts where the value goes on past a space (written whole up to there), or where
 *  the tail starts a word of `text` (the value written split, its rest past the space the read was cut at). Of every
 *  value's, the longest: a value that holds another is left out whole, not from the other's start. A value the text ends
 *  with whole is left for the cut, none of it left out. Found with a prefix table (Knuth-Morris-Pratt), in time that grows with the values and the text's tail,
 *  never their product: it runs on the runner's loop. */
function heldHeadStart(text: string, values: readonly string[]): number {
  // Each form's characters, whitespace aside, and after which of them it goes on past a space.
  const forms = values.flatMap((one) => [one, JSON.stringify(one).slice(1, -1), Buffer.from(one).toString("base64")]).map((form) => {
    const chars: string[] = [];
    const spaced: boolean[] = [];
    for (let i = 0; i < form.length; i++) {
      if (!SPACE.test(form[i]!)) chars.push(form[i]!);
      else if (chars.length) spaced[chars.length - 1] = true;
    }
    return { chars, spaced };
  });
  // Where each of the text's last characters stands, whitespace aside, as many as the longest form has, in order.
  const longest = forms.reduce((most, { chars }) => Math.max(most, chars.length), 0);
  const tail: number[] = [];
  for (let at = text.length - 1; at >= 0 && tail.length < longest; at--) if (!SPACE.test(text[at]!)) tail.push(at);
  tail.reverse();
  let start = text.length;
  for (const { chars, spaced } of forms) {
    const n = chars.length;
    if (n < 2) continue;
    // border[i]: the longest head of the form, short of chars[0..i] itself, that chars[0..i] ends with.
    const border = new Int32Array(n);
    for (let i = 1, k = 0; i < n; i++) {
      while (k > 0 && chars[i] !== chars[k]) k = border[k - 1]!;
      if (chars[i] === chars[k]) k++;
      border[i] = k;
    }
    // The longest head of the form the text's tail ends with, then each shorter one it ends with, longest first.
    let k = 0;
    for (const at of tail.slice(-n)) {
      while (k > 0 && (k === n || text[at] !== chars[k])) k = border[k - 1]!;
      if (text[at] === chars[k]) k++;
    }
    if (k === n) continue;
    for (; k > 0; k = border[k - 1]!) {
      const at = tail[tail.length - k]!;
      if (spaced[k - 1] || at === 0 || SPACE.test(text[at - 1]!)) {
        start = Math.min(start, at);
        break;
      }
    }
  }
  return start;
}

/** A layer read past LAYER_BYTES (instructionLayersRead `wide`) cut with `cut`, then trimmed to LAYER_BYTES: cut on the
 *  whole text it came from, so a value the limit falls inside is cut whole. A read that came back full (2 × LAYER_BYTES,
 *  as UTF-8) may end inside a word, a held value or a private key block: each is left out before the cut, never kept in
 *  part. Cut where the run holds every key it was granted, so `cut` knows them all. */
export function cutLayer(text: string, cut: LayerCut): string {
  if (Buffer.byteLength(text) < 2 * LAYER_BYTES) return layerBytes(cut(text));
  const words = text.slice(0, Math.max(0, text.search(/\s\S*$/)));
  return layerBytes(cut(words.slice(0, Math.min(heldHeadStart(words, heldStrings(cut.offered?.() ?? [])), openKeyStart(words)))));
}

/** Where the last private key block of `text` starts when the text ends inside it (its BEGIN line read, no END line after
 *  it); text.length else. The cut's shape finds such a block's BEGIN line alone, so a full read that ends inside one
 *  leaves all of it out, held or not. */
function openKeyStart(text: string): number {
  let last: number | undefined;
  for (const begin of text.matchAll(/-----BEGIN(?: [A-Z0-9]+){0,8} PRIVATE KEY-----/g)) last = begin.index;
  return last === undefined || /-----END(?: [A-Z0-9]+){0,8} PRIVATE KEY-----/.test(text.slice(last)) ? text.length : last;
}

/** `text` cut to LAYER_BYTES of UTF-8 at a character's start, never inside one. */
function layerBytes(text: string): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= LAYER_BYTES) return text;
  let end = LAYER_BYTES;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8");
}

/** Folder `folder`'s AGENTS.md, else its CLAUDE.md, cut at LAYER_BYTES, or with `wide` at 2 × LAYER_BYTES (for cutLayer);
 *  undefined when it has neither. */
async function layerOf(disk: Pick<ArchilDisk, "getRange">, folder: string, wide = false): Promise<string | undefined> {
  for (const name of ["AGENTS.md", "CLAUDE.md"]) {
    try {
      const got = await disk.getRange(`${folder}/${name}`, `bytes=0-${(wide ? 2 : 1) * LAYER_BYTES - 1}`);
      // 416: an empty file (the range starts past its end).
      return got.status === 416 ? "" : Buffer.from(got.body).toString("utf8");
    } catch (error) {
      if ((error as { status?: unknown })?.status === 404) continue;
      throw error;
    }
  }
  return undefined;
}

/** How long a pane's start waits for one folder's instructions on the workspace disk (instructionLayers): long enough
 *  for a cold disk's first reads (a key minted, the gateway reached: seconds, twice where a folder has no AGENTS.md), so
 *  only a disk that does not answer leaves them out. pane-loop.ts reads them beside the pane's own setup. */
export const LAYER_MS = 30_000;

/** A layer's read that did not answer within its time (instructionLayersRead): this module's own value, compared by
 *  identity, so no file's text (one that says `late`, say) is ever taken for it. */
const LATE: unique symbol = Symbol("late");

/** The instruction layers people write on a workspace disk, read at a pane's claim: the workspace's desk/AGENTS.md and
 *  agent `agentId`'s agents/<agent>/AGENTS.md (each CLAUDE.md where there is no AGENTS.md). A layer that can't be read,
 *  or isn't read within `ms`, is said on `log` and left out: the pane starts with the others, never held by a slow disk. */
export async function instructionLayers(disk: Pick<ArchilDisk, "getRange">, agentId: string, log: (line: string) => void, ms = LAYER_MS): Promise<{ workspace?: string; agent?: string }> {
  return (await instructionLayersRead(disk, agentId, log, ms)).layers;
}

/** instructionLayers, with the folders whose layer could not be read or was not read within `ms` (`unread`), each left
 *  out of `layers`: a folder with neither AGENTS.md nor CLAUDE.md is no layer and is not one of them. With `wide`, each
 *  read up to 2 × LAYER_BYTES and not trimmed, for its caller to cut (cutLayer). */
export async function instructionLayersRead(disk: Pick<ArchilDisk, "getRange">, agentId: string, log: (line: string) => void, ms = LAYER_MS, wide = false): Promise<{ layers: { workspace?: string; agent?: string }; unread: string[] }> {
  const unread: string[] = [];
  const read = async (folder: string): Promise<string | undefined> => {
    let timer: NodeJS.Timeout | undefined;
    try {
      const late = new Promise<typeof LATE>((resolve) => { timer = setTimeout(() => resolve(LATE), ms); });
      const got = await Promise.race([layerOf(disk, folder, wide), late]);
      if (got !== LATE) return got;
      log(`the instructions in ${folder}/ on the workspace disk were not read in ${ms} ms, so the pane starts without them`);
      unread.push(`${folder}/`);
      return undefined;
    } catch (error) {
      log(`the instructions in ${folder}/ on the workspace disk could not be read, so the pane starts without them: ${error instanceof Error ? error.message : String(error)}`);
      unread.push(`${folder}/`);
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  };
  const own = agentFolderKey(agentId);
  const [workspace, agent] = await Promise.all([read("desk"), read(own)]);
  // Said at every pane's start, found or not, so a pane that starts without them shows why in the server's log.
  const said = (folder: string, text: string | undefined) => `${folder}/ ${text === undefined ? "none" : `${Buffer.byteLength(text)} bytes`}`;
  log(`the instructions on the workspace disk at this pane's start: ${said("desk", workspace)}, ${said(own, agent)}`);
  return { layers: { ...(workspace !== undefined ? { workspace } : {}), ...(agent !== undefined ? { agent } : {}) }, unread };
}
