// Seeds a run's `project/` folder from its named local project before a turn begins and syncs newly written
// or modified files under `project/` back to `<data>/projects/<slug>/` when the claim finishes.
import { createHash } from "node:crypto";
import { safeProjectPath } from "../file-under-cut.js";
import { cutsAsText, FILE_LIST_CAP, listFiles, RUN_FILE_CUT_MAX } from "../run-files.js";
import { typeOf } from "../file-types.js";
import { checkWriteDepth } from "../home-path.js";
import { getProject, openProjectWorkspace, PROJECT_RUN_DIR, type ProjectView } from "../projects.js";
import type { Store } from "../store/index.js";
import type { Workspace } from "../workspace/workspace.js";

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** System prompt section telling the team lead and workers about their shared project folder. */
export function projectPromptSection(project: Pick<ProjectView, "id" | "name" | "description">): string {
  const details = project.description ? ` — ${project.description}` : "";
  return `# Project\nYou are working in project "${project.name}" (${project.id})${details}.\nThe project's shared files are in \`${PROJECT_RUN_DIR}/\` inside your working folder. Both the team lead and specialist agents share this project folder: any files you create or update under \`${PROJECT_RUN_DIR}/\` are saved back to the project when your turn finishes.`;
}

export interface RunProjectSession {
  readonly project: ProjectView;
  readonly note: string;
  /** Syncs files created or changed under `project/` in the run's workspace back to `<data>/projects/<slug>/`. */
  syncBack(cut?: (text: string) => string): Promise<void>;
}

/** Joins optional prompt notes (such as pull request checkout and shared project notes). */
export function combinePromptNotes(...notes: readonly (string | undefined)[]): string | undefined {
  const present = notes.filter((note): note is string => typeof note === "string" && note.length > 0);
  return present.length ? present.join("\n\n") : undefined;
}

/** Seeds `project/` in `runWorkspace` from `<data>/projects/<slug>/` and returns a `syncBack` hook for claim end. */
export async function prepareRunProject(
  store: Pick<Store, "settings" | "runs">,
  data: string,
  runId: string,
  projectId: string | undefined,
  runWorkspace: Workspace,
  log?: (message: string) => void,
): Promise<RunProjectSession | undefined> {
  if (!projectId) return undefined;
  const workspace = await store.runs.workspace(runId);
  const project = await getProject(store.settings, projectId, workspace);
  if (!project) return undefined;
  const projectWs = await openProjectWorkspace(data, project.slug, workspace, true);
  if (!projectWs) return undefined;

  const seeded = new Map<string, string>();
  const { files } = await listFiles(projectWs, FILE_LIST_CAP);
  for (const file of files) {
    if (file.unreadable) continue;
    try {
      const rel = safeProjectPath(file.path);
      const bytes = file.size_bytes === 0 ? new Uint8Array(0) : await projectWs.read(rel, { offset: 0, length: file.size_bytes });
      const target = `${PROJECT_RUN_DIR}/${rel}`;
      const existing = await runWorkspace.stat(target).catch(() => undefined);
      if (!existing) {
        await runWorkspace.write(target, bytes);
        seeded.set(rel, sha256(bytes));
      } else if (existing.kind === "file") {
        // Keep a file the run already holds from an earlier turn, unless it matches the previous project copy.
        const current = existing.size === 0 ? new Uint8Array(0) : await runWorkspace.read(target, { offset: 0, length: existing.size });
        seeded.set(rel, sha256(current));
      }
    } catch (error) {
      log?.(`run ${runId}: skipped project file ${file.path}: ${(error as Error)?.message ?? error}`);
    }
  }

  return {
    project,
    note: projectPromptSection(project),
    async syncBack(cut?: (text: string) => string): Promise<void> {
      const runFiles = await listFiles(runWorkspace, FILE_LIST_CAP).catch(() => ({ files: [] as { path: string; size_bytes: number; unreadable?: true }[] }));
      const prefix = `${PROJECT_RUN_DIR}/`;
      for (const file of runFiles.files) {
        if (file.unreadable || !file.path.startsWith(prefix)) continue;
        const rel = file.path.slice(prefix.length);
        try {
          safeProjectPath(rel);
          checkWriteDepth(rel);
          const bytes = file.size_bytes === 0 ? new Uint8Array(0) : await runWorkspace.read(file.path, { offset: 0, length: file.size_bytes });
          const digest = sha256(bytes);
          if (seeded.get(rel) === digest) continue;
          let outBytes: Uint8Array = bytes;
          if (cut && cutsAsText(typeOf(rel)) && bytes.length <= RUN_FILE_CUT_MAX) {
            try {
              const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
              if (!text.includes("\u0000")) {
                const cleaned = cut(text);
                if (cleaned !== text) outBytes = Buffer.from(cleaned, "utf8");
              }
            } catch {
              // Binary bytes kept as-is.
            }
          }
          await projectWs.write(rel, outBytes);
          seeded.set(rel, sha256(outBytes));
        } catch (error) {
          log?.(`run ${runId}: could not sync project file ${rel}: ${(error as Error)?.message ?? error}`);
        }
      }
    },
  };
}
