// Persistent local named projects under <data>/projects/<slug>/ with metadata in the store.
// A run or mission started with `project_id` seeds its working `project/` folder from the project and syncs
// new or modified files back when a turn finishes, so a team lead and its specialist workers share project files safely.
import { createHash, randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { ApiError, type InputIssue, invalid } from "./errors.js";
import type { Settings, Store } from "./store/index.js";
import { isObject } from "./validate.js";
import { refuseLinkedFolders } from "./workspace/folder-links.js";
import { localWorkspace, makeFolderUnder } from "./workspace/local.js";
import type { Workspace } from "./workspace/workspace.js";

/** A project's slug (and id): lowercase letters, digits and hyphens, 1 to 64 characters. */
export const PROJECT_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
export const PROJECTS_DIR = "projects";
/** The subfolder inside a run's workspace where project files are seeded and synced back. */
export const PROJECT_RUN_DIR = "project";
export const PROJECT_NAME_MAX = 120;
export const PROJECT_DESCRIPTION_MAX = 2_000;
export const PROJECTS_MAX = 500;

const PROJECT_NAMESPACE = "projects";
const PROJECT_KEY_PREFIX = "project.v1.";

export interface ProjectRecord {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface ProjectView extends ProjectRecord {
  /** Relative folder label under the server's data directory (never an absolute host path). */
  readonly folder: string;
}

const keyPrefixFor = (workspace: string | null | undefined): string =>
  workspace ? `${PROJECT_NAMESPACE}|${workspace}|${PROJECT_KEY_PREFIX}` : PROJECT_KEY_PREFIX;

const keyFor = (id: string, workspace: string | null | undefined): string => `${keyPrefixFor(workspace)}${id}`;

/** Turns a display name into a valid project slug. */
export function slugifyProjectName(name: string): string {
  const base = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
  return base || "project";
}

/** Disk directory for a project: `<data>/projects/<slug>` unscoped, or isolated per workspace when scoped. */
export function projectFolder(data: string, slug: string, workspace?: string | null): string {
  if (!PROJECT_SLUG.test(slug)) {
    throw new ApiError("invalid_file_path", `Project slug ${JSON.stringify(slug)} is invalid.`);
  }
  if (!workspace) return join(data, PROJECTS_DIR, slug);
  const hash = createHash("sha256").update(workspace, "utf8").digest("hex").slice(0, 16);
  return join(data, PROJECTS_DIR, `_ws-${hash}`, slug);
}

/** Parses a stored settings value into a ProjectRecord, or undefined if malformed. */
export function projectRecordOf(value: unknown): ProjectRecord | undefined {
  if (!isObject(value)) return undefined;
  const { id, slug, name, description, created_at, updated_at } = value;
  if (
    typeof id !== "string" || !PROJECT_SLUG.test(id) ||
    typeof slug !== "string" || !PROJECT_SLUG.test(slug) ||
    typeof name !== "string" || !name.trim() ||
    (description !== null && typeof description !== "string") ||
    typeof created_at !== "string" ||
    typeof updated_at !== "string"
  ) return undefined;
  return { id, slug, name, description, created_at, updated_at };
}

export const projectViewOf = (record: ProjectRecord): ProjectView => ({
  ...record,
  folder: `${PROJECTS_DIR}/${record.slug}`,
});

/** Validates a `project_id` field on run or mission start. */
export function projectIdIssues(value: unknown, field = "project_id"): InputIssue[] {
  if (value === undefined) return [];
  if (typeof value !== "string" || !PROJECT_SLUG.test(value)) {
    return [{ field, reason: "bad_format", message: `${field} must be a lowercase project slug (letters, digits, and hyphens, 1 to 64 characters).` }];
  }
  return [];
}

/** Validates a POST /projects body. */
export function createProjectIssues(body: Record<string, unknown>): InputIssue[] {
  const issues: InputIssue[] = [];
  if (typeof body.name !== "string" || !body.name.trim()) {
    issues.push({ field: "name", reason: body.name === undefined ? "missing" : "wrong_type", message: "name is a non-empty string." });
  } else if (body.name.trim().length > PROJECT_NAME_MAX) {
    issues.push({ field: "name", reason: "too_long", message: `name is at most ${PROJECT_NAME_MAX} characters.` });
  }
  if (body.slug !== undefined) {
    if (typeof body.slug !== "string" || !PROJECT_SLUG.test(body.slug)) {
      issues.push({ field: "slug", reason: "bad_format", message: "slug must be 1 to 64 lowercase letters, digits, or hyphens, starting and ending with a letter or digit." });
    }
  }
  if (body.description !== undefined && body.description !== null) {
    if (typeof body.description !== "string") {
      issues.push({ field: "description", reason: "wrong_type", message: "description is a string or null." });
    } else if (body.description.length > PROJECT_DESCRIPTION_MAX) {
      issues.push({ field: "description", reason: "too_long", message: `description is at most ${PROJECT_DESCRIPTION_MAX} characters.` });
    }
  }
  return issues;
}

type ProjectSettings = Pick<Settings, "get" | "putIfAbsent" | "all">;

/** Lists all projects in `workspace`, newest first. */
export async function listProjects(settings: ProjectSettings, workspace?: string | null): Promise<ProjectView[]> {
  const rows = await settings.all({ prefix: keyPrefixFor(workspace) });
  const out: ProjectView[] = [];
  for (const row of rows) {
    const rec = projectRecordOf(row.value);
    if (rec) out.push(projectViewOf(rec));
  }
  return out.sort((a, b) => b.created_at.localeCompare(a.created_at) || a.id.localeCompare(b.id));
}

/** Reads one project by id/slug in `workspace`, or undefined when absent. */
export async function getProject(settings: ProjectSettings, id: string, workspace?: string | null): Promise<ProjectView | undefined> {
  if (!PROJECT_SLUG.test(id)) return undefined;
  const rec = projectRecordOf(await settings.get(keyFor(id, workspace)));
  return rec ? projectViewOf(rec) : undefined;
}

/** Opens the confined LocalWorkspace for `slug` under `<data>/projects/<slug>/`. Never follows symlinks. */
export async function openProjectWorkspace(data: string, slug: string, workspace: string | null | undefined, make: boolean): Promise<Workspace | null> {
  const dir = projectFolder(data, slug, workspace);
  await refuseLinkedFolders(data, dir);
  if (make) await makeFolderUnder(data, dir);
  const st = await lstat(dir).catch(() => null);
  if (st?.isDirectory()) return localWorkspace(dir, { under: data });
  if (make) throw new ApiError("system_file_forbidden", "A symbolic link is on the way to this project folder.", { details: { reason: "link" } });
  return null;
}

/** Creates a new named project, makes its directory `<data>/projects/<slug>/`, and persists its metadata. */
export async function createProject(
  store: Pick<Store, "settings">,
  data: string,
  body: Record<string, unknown>,
  workspace?: string | null,
  now: () => number = Date.now,
): Promise<ProjectView> {
  const issues = createProjectIssues(body);
  if (issues.length) throw invalid(issues);
  const name = (body.name as string).trim();
  const explicitSlug = typeof body.slug === "string" ? body.slug : undefined;
  const description = typeof body.description === "string" ? body.description.trim() || null : null;
  const baseSlug = explicitSlug ?? slugifyProjectName(name);
  const prefix = keyPrefixFor(workspace);

  const tryCreate = async (slug: string): Promise<ProjectRecord | undefined> => {
    const iso = new Date(now()).toISOString();
    const nonce = randomUUID();
    const record: ProjectRecord = { id: slug, slug, name, description, created_at: iso, updated_at: iso };
    const saved = await store.settings.putIfAbsent(keyFor(slug, workspace), { ...record, nonce }, { prefix, limit: PROJECTS_MAX });
    if (saved === undefined) {
      throw new ApiError("bad_request", `This workspace holds ${PROJECTS_MAX} projects, the most it may.`);
    }
    return isObject(saved) && saved.nonce === nonce ? record : undefined;
  };

  let created: ProjectRecord | undefined;
  if (explicitSlug) {
    created = await tryCreate(explicitSlug);
    if (!created) throw new ApiError("name_taken", `A project named "${explicitSlug}" already exists.`);
  } else {
    for (let attempt = 1; attempt <= 100; attempt++) {
      const suffix = attempt === 1 ? "" : `-${attempt}`;
      const candidate = `${baseSlug.slice(0, 64 - suffix.length).replace(/-+$/g, "") || "project"}${suffix}`;
      created = await tryCreate(candidate);
      if (created) break;
    }
    if (!created) throw new ApiError("name_taken", `Could not find a free slug for project "${name}".`);
  }

  await openProjectWorkspace(data, created.slug, workspace, true);
  return projectViewOf(created);
}
