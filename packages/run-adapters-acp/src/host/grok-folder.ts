// Grok Build's saved sessions, given this start's work folder and our agent. Written for AgentRun.
//
// Grok 2.0.25 keeps, for each session, a row of `.grok/agent-host/data.sqlite` that names the folder it works in and the
// agent it runs as, and on session/load goes by that row, whatever folder and GROK_AGENT the start gives:
//  - with the folder of an earlier start, since removed, every session/prompt is refused as Invalid params, kind
//    `session_folder_removed`;
//  - with no row, it takes the folder from the session's `meta.json` and runs as its default agent, its own tools
//    offered to its model (which the proxy then refuses: grok-proxy.ts).
// So the store is never kept between starts (the conversation is in each session's own), and before Grok starts it is
// written afresh with a row for each session restored: this start's folder, our agent, and nothing Grok wrote.
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

// Read through a variable: a Bun build bundles node:sqlite as missing.
const NODE_SQLITE = "node:sqlite";

/** Has each session restored under `home` go on in `work` as Grok's agent `agent`. Nothing to do on a first start. A
 *  start that ended (`signal`) writes nothing: a later one may have the same HOME, so the look at the signal and every
 *  write below it are one step, with no wait between. */
export async function placeGrokSessions(home: string, work: string, agent: string, signal?: AbortSignal): Promise<void> {
  const { DatabaseSync } = (await import(NODE_SQLITE)) as typeof import("node:sqlite");
  signal?.throwIfAborted();
  const host = join(home, ".grok", "agent-host");
  const file = join(host, "data.sqlite");
  // One restored from records made when it was kept.
  for (const end of ["", "-wal", "-shm"]) rmSync(file + end, { force: true });
  const sessions = join(host, "sessions");
  const ids = existsSync(sessions) ? readdirSync(sessions) : [];
  if (ids.length === 0) return;
  // Named as Grok names it at a first start: the name is in the first message of each request.
  const projectDir = join(host, "projects", work.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, ""));
  mkdirSync(projectDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  try {
    // Grok's own tables, as it makes them.
    for (const table of ["ItemTable", "cursorDiskKV"]) db.exec(`CREATE TABLE ${table} (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)`);
    db.exec("PRAGMA user_version = 1");
    const put = db.prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)");
    for (const id of ids) put.run(`agentHostDaemon:execConfig:${id}`, JSON.stringify({ workspacePaths: [work], projectDir, owningClientInstanceId: "grok-tui", mainAgent: agent }));
  } finally {
    db.close();
  }
}
