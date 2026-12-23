// Operator-owned authorizations for accounts connected before workspace identities. Neither the run nor
// its journal can supply this file. Each process reads its own read-only mount on every binding check.
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { COMPOSIO_ACCOUNT_ID, COMPOSIO_USER_ID, composioServerId, composioWorkspaceReserved, composioWorkspaceUser } from "./composio-preset.js";
import { ApiError } from "./errors.js";
import type { ComposioBinding } from "./store/seal.js";
import { MCP_SERVER_NAME } from "./tool-names.js";
import { isObject } from "./validate.js";
import { WORKSPACE } from "./workspace-scope.js";

const FILE = "AGENTRUN_COMPOSIO_GRANTS_FILE";
const REQUIRED = "composio.grants_required";
type Reader = { get(key: string): Promise<unknown> };

type Grant = {
  workspace: string;
  server: string;
  composio_server_id: string;
  local_user_id: string;
  user_id: string;
  connected_account_id: string;
  enabled: boolean;
};

const user = (value: unknown): value is string =>
  typeof value === "string" && COMPOSIO_USER_ID.test(value) && !composioWorkspaceReserved(value);

function valid(row: unknown): row is Grant {
  return isObject(row) && Object.keys(row).length === 7
    && typeof row.workspace === "string" && WORKSPACE.test(row.workspace)
    && typeof row.server === "string" && MCP_SERVER_NAME.test(row.server)
    && typeof row.composio_server_id === "string" && /^[A-Za-z0-9_.-]{1,128}$/.test(row.composio_server_id)
    && user(row.local_user_id) && user(row.user_id)
    && typeof row.connected_account_id === "string" && COMPOSIO_ACCOUNT_ID.test(row.connected_account_id)
    && typeof row.enabled === "boolean";
}

const unavailable = () => new ApiError("unavailable", "The operator's Composio account grants could not be verified. No account was selected.");

async function grants(settings: Reader): Promise<Grant[]> {
  const path = process.env[FILE];
  if (path === undefined && await settings.get(REQUIRED) === undefined) return [];
  try {
    if (!path || !isAbsolute(path)) throw unavailable();
    const file = await open(path, "r");
    let rows: unknown;
    try {
      const stat = await file.stat();
      if (!stat.isFile() || (stat.mode & 0o022) !== 0) throw unavailable();
      rows = JSON.parse(await file.readFile("utf8"));
    } finally {
      await file.close();
    }
    if (!Array.isArray(rows) || !rows.every(valid)) throw unavailable();
    const seen = new Set<string>();
    for (const row of rows) {
      const key = JSON.stringify([row.workspace, row.server, row.composio_server_id, row.local_user_id, row.connected_account_id]);
      if (seen.has(key)) throw unavailable();
      seen.add(key);
    }
    return rows;
  } catch {
    // No path, provider identity or parser diagnostic in the refusal.
    throw unavailable();
  }
}

/** A runner or a restarted server missing the operator mount must not treat mapped users as ordinary unscoped users. */
export async function requireComposioGrants(settings: Reader & { put(key: string, value: unknown): Promise<void> }): Promise<void> {
  await grants(settings);
  if (process.env[FILE] !== undefined) await settings.put(REQUIRED, true);
}

/** Resolve from the authenticated run workspace and the saved server. Disabled rows continue reserving their
 *  identities. A grant selects only its explicit account. Without a grant a workspace can only use its derived user. */
export async function resolveComposioBinding(settings: Reader, workspace: string | null | undefined, server: string, url: string, local: string, account?: string): Promise<ComposioBinding | undefined> {
  const rows = await grants(settings);
  if (composioWorkspaceReserved(local)) return undefined;
  const mappedUser = rows.some((row) => row.user_id.toLowerCase() === local.toLowerCase());
  const mappedAccount = rows.some((row) => row.connected_account_id === account);
  const fields = account === undefined ? {} : { connected_account_id: account };
  if (workspace == null) return mappedUser || mappedAccount ? undefined : { user_id: local, ...fields };
  const id = composioServerId(url);
  const grant = rows.find((row) => row.workspace === workspace && row.server === server && row.composio_server_id === id
    && row.local_user_id === local && row.connected_account_id === account);
  if (grant?.enabled) return { local_user_id: local, user_id: grant.user_id, connected_account_id: grant.connected_account_id, composio_server_id: grant.composio_server_id };
  // The same local name can still connect a new account under its workspace's derived identity.
  if (mappedAccount || (!account && (mappedUser || rows.some((row) => row.workspace === workspace && row.server === server && row.local_user_id === local)))) return undefined;
  return { local_user_id: local, user_id: composioWorkspaceUser(workspace, local), ...fields };
}
