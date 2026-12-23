// EXPERIMENTAL: desk_write, a pane's one way to write the workspace disk outside its own workspace (workspace-disk.ts). A
// pane mounts its agent's workspace at /workspace, and the disk's desk/ and repos/ read-only at /ws (pane-folder.ts), so
// its commands write nothing else there. The server writes for it, through the disk's file API, which a pane never holds:
//   desk/<file>               the workspace's notes and instructions (desk/AGENTS.md, which every agent reads)
//   agents/<agent>/AGENTS.md  that pane's own agent's instructions
// and nothing else: not the rest of the agent's folder (runs/ holds each run's files, which are its own person's), not the
// pane's own workspace (agents/<agent>/workspace: its box holds that folder, and the pane writes it directly at
// /workspace), not another agent's folder, wt/, repos/ or the disk's root. The path's rules are the API's for a
// person's write (workspace-disk-files.ts diskFilePath). Each write is one PUT, so a reader sees the old file or the new
// one, never half of it; of two at once, the last one wins.
import { WORKSPACE_VIEW } from "@parcha/agentrun-computer";
import { ApiError } from "../errors.js";
import { diskFilePath } from "../workspace-disk-files.js";
import { archilWorkspace } from "./archil.js";
import type { ArchilDisk } from "./archil-disk.js";
import { agentFolderKey, agentInstructionsKey } from "./workspace-disk.js";

/** The most bytes one desk_write writes: small enough that its MCP request fits the pane server's body limit
 *  (pane-mcp.ts BODY_MAX, 1 MiB) even when JSON escapes every byte as \uXXXX (6 bytes each), path and wrapper included. */
export const DESK_WRITE_BYTES = 128 * 1024;

/** /ws/, where a pane reads the disk. */
const WORKSPACE_VIEW_PREFIX = `${WORKSPACE_VIEW}/`;

export type DeskAnswer = { ok: boolean; text: string; refused?: true };

/** The disk path `path` names: as the disk holds it (desk/notes.md), or as a pane names it under /ws. */
function onDisk(path: string): string {
  const trimmed = path.trim();
  return trimmed.startsWith(WORKSPACE_VIEW_PREFIX) ? trimmed.slice(WORKSPACE_VIEW_PREFIX.length) : trimmed.replace(/^\/+/, "");
}

/** Why agent `agentId`'s pane may not write `rel` (a path diskFilePath took), or undefined when it may. */
export function deskRefusal(rel: string, agentId: string): string | undefined {
  const own = agentFolderKey(agentId);
  if (rel.startsWith("desk/")) return undefined;
  if (rel === `${own}/workspace` || rel.startsWith(`${own}/workspace/`)) return `${own}/workspace is this pane's own /workspace: write it there directly`;
  if (rel === agentInstructionsKey(agentId)) return undefined;
  const writes = `a pane writes desk/ and its own agent's instructions, ${agentInstructionsKey(agentId)}`;
  if (rel.startsWith("agents/") && !rel.startsWith(`${own}/`)) return `another agent's folder is that agent's own: ${writes}`;
  return writes;
}

/** desk_write for agent `agentId`'s pane on workspace disk `disk` (pane-mcp.ts PaneMcpOptions.desk). A call whose
 *  `signal` was stopped before its write runs (cancelled while it waited in the pane's queue behind another call) writes
 *  nothing: one PUT, once started, lands whole or not at all. */
export function deskWriter(disk: ArchilDisk, agentId: string): (path: string, content: string, signal?: AbortSignal) => Promise<DeskAnswer> {
  return async (path, content, signal) => {
    let rel: string;
    try {
      rel = diskFilePath(onDisk(path), true, { decoded: true });
    } catch (error) {
      return { ok: false, refused: true, text: `Nothing was written: ${error instanceof ApiError ? error.message : String(error)}` };
    }
    const refusal = deskRefusal(rel, agentId);
    if (refusal !== undefined) return { ok: false, refused: true, text: `Nothing was written to ${rel}: ${refusal}.` };
    const bytes = Buffer.from(content, "utf8");
    if (bytes.length > DESK_WRITE_BYTES) return { ok: false, refused: true, text: `Nothing was written to ${rel}: it is ${bytes.length} bytes, and desk_write writes at most ${DESK_WRITE_BYTES}.` };
    if (signal?.aborted) return { ok: false, text: `Nothing was written to ${rel}: the call was stopped before its write ran.` };
    const cut = rel.indexOf("/");
    await archilWorkspace(disk, rel.slice(0, cut)).write(rel.slice(cut + 1), bytes);
    const read = rel.startsWith("desk/") ? `Every pane reads it at ${WORKSPACE_VIEW_PREFIX}${rel} within a few seconds.` : "This agent's next pane is told it at its start.";
    return { ok: true, text: `Wrote ${rel} (${bytes.length} bytes). ${read}` };
  };
}
