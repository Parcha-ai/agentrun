// Grok Build's saved sessions, moved to this start's work folder. Written for AgentRun.
//
// Grok 2.0.25 keeps the folder a session began in, and goes on in it whatever folder session/load names: once it is gone
// (another start here has another), every session/prompt is refused as Invalid params, kind `session_folder_removed`.
// It keeps it twice: in the session's `meta.json`, and in a row of `.grok/agent-host/data.sqlite`, which wins. The recipe
// keeps no copy of that store (the conversation is in the session's own), so meta.json alone says where a session goes on.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Names `work` as the folder of every session kept under `home`, before Grok starts there. Nothing to do on a first
 *  start; a file in another form is left as it is, and Grok answers for it. */
export function moveGrokSessions(home: string, work: string): void {
  const sessions = join(home, ".grok", "agent-host", "sessions");
  let ids: string[];
  try {
    ids = readdirSync(sessions);
  } catch {
    return;
  }
  for (const id of ids) {
    const file = join(sessions, id, "meta.json");
    let meta: unknown;
    try {
      meta = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    if (typeof meta !== "object" || meta === null || !Array.isArray((meta as { workspacePaths?: unknown }).workspacePaths)) continue;
    writeFileSync(file, JSON.stringify({ ...meta, workspacePaths: [work] }), { mode: 0o600 });
  }
}
