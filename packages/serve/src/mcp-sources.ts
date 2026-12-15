// What a saved MCP server is, for a template's apply to map its MCP needs onto (templates.ts serversFor): where its tools
// come from (`source`: composio, github or url) and the toolkit they are (`toolkit`, a template's own name for them,
// mcp:<toolkit>/<tool>). It is recorded when the server is saved, from what made it, and never read off its address or
// its name: the Composio preset records composio and its toolkit; a server on the GitHub App's tokens (auth github_app)
// is github/github; anything else is url, with the toolkit its owner gives it (a save's `toolkit`, Settings), else none.
// The record is one row of store.settings per server (mcpSourceKey). The token's first save of a name writes it in the
// store transaction that writes the row (McpTokensMark made); any other save writes it after the row, a write of its own.
// It names the server row it was written for (`of`, the row's created_at, which a save over the row keeps), and is read
// only for that row. A removal drops it only while it is still the one the removal read (Settings.removeIf), so one a
// server saved again under the name wrote meanwhile stays; one left behind by a removal cut short is never read as what a
// server saved again under the name is.
// The record also says who saved the row: `by: "token"` when the API token saved it (a request the secret-write gate read,
// server.ts), for the gate's check that the token deletes only a server it saved (mcp-secret-writes.ts). A row the owner
// saved has no mark, and stays the owner's: the token's save over it leaves it unmarked, and the owner's save over the
// token's row drops the mark in the store's transaction that writes the row, once the row is written (McpOwnersMark): an
// owner's save refused leaves the mark, and the server the token's.
import type { InputIssue } from "./errors.js";
import { MCP_SERVER_NAME } from "./tool-names.js";
import { isObject } from "./validate.js";

export const MCP_SOURCES = ["composio", "github", "url"] as const;
export type McpSource = (typeof MCP_SOURCES)[number];
/** A saved server's source and toolkit (none: a url server its owner has said nothing of), and for a gateway server the
 *  prefix its gateway adds to each tool name it lists (`tool_prefix`, mcp-probe.ts toolPrefixOf), when it has one, and
 *  `tools_declared` when its tools are the ones its save declared (mcp-probe.ts declaredToolsOf), never a listing's. */
export type SourceRecord = { source: McpSource; toolkit: string | null; tool_prefix?: string; tools_declared?: true };

/** What a save body's `source` says a fake MCP server stands in for, with the body's `toolkit` (an eval's own server
 *  alone takes it: ServeOptions.mcpStandIns), or an issue. Undefined: the body names none. */
export function standInGiven(body: Record<string, unknown>, toolkit: string | null | undefined, issues: InputIssue[]): SourceRecord | undefined {
  if (body.source === undefined) return undefined;
  if (typeof body.source !== "string" || !(MCP_SOURCES as readonly string[]).includes(body.source)) issues.push({ field: "source", reason: "not_an_option", message: `source is what the fake stands in for: ${MCP_SOURCES.join(", ")}` });
  else if (!toolkit) issues.push({ field: "toolkit", reason: "missing", message: "A fake standing in for a package's need names the need's toolkit." });
  else return { source: body.source as McpSource, toolkit };
  return undefined;
}

export { mcpSourceKey } from "./store/mcp-record-keys.js";

const GITHUB: SourceRecord = { source: "github", toolkit: "github" };
const NONE: SourceRecord = { source: "url", toolkit: null };

/** A saved server row as its record is bound to it: created_at, kept by every save over the row (none: no row yet). */
export type RecordedRow = { auth: string; createdAt?: number };

/** The settings value a record is stored as, bound to the server row it was written for. `standIn`: an eval's fake
 *  standing in for a need (standInGiven), the one record that may say github. `byToken`: the API token saved the row. */
export const storedSource = (record: SourceRecord, row: { createdAt: number }, standIn = false, byToken = false): SourceRecord & { of: number; stand_in?: true; by?: "token" } => ({ ...record, of: row.createdAt, ...(standIn ? { stand_in: true as const } : {}), ...(byToken ? { by: "token" as const } : {}) });

/** Whether the stored record `value`, read for the server row created at `createdAt`, says the API token saved that row.
 *  No record, one written for another row, or one with no mark: the owner's. */
export const savedByToken = (value: unknown, createdAt: number | undefined): boolean => isObject(value) && createdAt !== undefined && value.of === createdAt && value.by === "token";

/** A stored record as it stands once the owner saves over the token's row: the same, without the token's mark. The store
 *  writes it so in the owner's write's own transaction (store/sqlite/store.ts dropTokensMark); tests write it to stand for
 *  that save. */
export const ownersRecord = (value: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(value).filter(([field]) => field !== "by"));

/** Whether the stored value `value` was written for another server row than the one created at `createdAt`: a record left
 *  behind, which a removal of this row leaves for the row it is. */
export const recordedForAnother = (value: unknown, createdAt: number): boolean => isObject(value) && typeof value.of === "number" && value.of !== createdAt;

/** A stored record read for the row created at `createdAt`, or undefined when it is not one or was written for another row
 *  (fail to url with none, never to another server's toolkit). Only composio and url are recorded: github is the auth's,
 *  but for an eval's fake that stands in for it (its record marked stand_in, written on the eval's own server alone). */
function recordOf(value: unknown, createdAt: number | undefined): SourceRecord | undefined {
  if (!isObject(value) || createdAt === undefined || value.of !== createdAt) return undefined;
  if (value.source !== "composio" && value.source !== "url" && !(value.source === "github" && value.stand_in === true)) return undefined;
  const toolkit = value.toolkit === null ? null : typeof value.toolkit === "string" && MCP_SERVER_NAME.test(value.toolkit) ? value.toolkit : undefined;
  if (toolkit === undefined) return undefined;
  const prefix = typeof value.tool_prefix === "string" && value.tool_prefix !== "" ? value.tool_prefix : undefined;
  return { source: value.source, toolkit, ...(prefix ? { tool_prefix: prefix } : {}), ...(value.tools_declared === true ? { tools_declared: true as const } : {}) };
}

/** What the saved server `row` is: github/github on the GitHub App's tokens, else its record (the one written for this
 *  row), else url with no toolkit. */
export function sourceOf(row: RecordedRow, recorded: unknown): SourceRecord {
  if (row.auth === "github_app") return { ...GITHUB };
  return recordOf(recorded, row.createdAt) ?? { ...NONE };
}

/** A save body's `toolkit`, checked when given (null clears it); an issue when it is not one. Absent: nothing to write. */
export function toolkitGiven(body: Record<string, unknown>, issues: InputIssue[]): string | null | undefined {
  if (body.toolkit === undefined) return undefined;
  if (body.toolkit === null || (typeof body.toolkit === "string" && MCP_SERVER_NAME.test(body.toolkit))) return body.toolkit as string | null;
  issues.push({ field: "toolkit", reason: "bad_format", message: `toolkit is the toolkit its tools are, as a template names them (mcp:<toolkit>/<tool>): ${MCP_SERVER_NAME.source}, or null for none` });
  return undefined;
}

/** The record a save writes, from what made it: the preset's (`made`: composio and its toolkit), else, for the owner's
 *  `toolkit`, the server's source as it is (a composio one stays composio; any other is url) with that toolkit. None on the
 *  GitHub App's tokens (always github/github, whose toolkit is github), nor when nothing is given (the server keeps what
 *  it has). */
export function sourceToWrite(made: SourceRecord | undefined, toolkit: string | null | undefined, was: SourceRecord, auth: string, issues: InputIssue[]): SourceRecord | undefined {
  if (auth === "github_app") {
    if (made || (toolkit !== undefined && toolkit !== "github")) issues.push({ field: "toolkit", reason: "not_an_option", message: "A server on the GitHub App's tokens is GitHub's hosted MCP: its source and toolkit are github." });
    return undefined;
  }
  if (made) return made;
  if (toolkit === undefined) return undefined;
  const source = was.source === "composio" ? "composio" : "url";
  if (source === "composio" && !toolkit) {
    issues.push({ field: "toolkit", reason: "missing", message: "A composio server names its toolkit, as Composio slugs it (gmail, slack, hackernews...)." });
    return undefined;
  }
  return { source, toolkit };
}
