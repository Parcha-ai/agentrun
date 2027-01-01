// Named project routes: GET /v2/projects, POST /v2/projects, GET /v2/projects/{project_id},
// GET /v2/projects/{project_id}/files, and GET /v2/projects/{project_id}/files/{path}.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { RunOrigin } from "../agent-rows.js";
import { BODY_FIELDS } from "../body-fields.js";
import { ApiError, invalid } from "../errors.js";
import { projectFileUnderCut, safeProjectPath } from "../file-under-cut.js";
import { typeOf } from "../file-types.js";
import { decodedPath } from "../home-path.js";
import { send } from "../http-reply.js";
import { createProject, getProject, listProjects, openProjectWorkspace } from "../projects.js";
import { cutFileText } from "../run-file-cut.js";
import { cutsAsText, entryAt, FILE_LIST_CAP, fileListOf, listFiles, RUN_FILE_CUT_MAX, sendFile as sendWorkspaceFile } from "../run-files.js";
import type { Store } from "../store/index.js";
import { type Json, unknownFields } from "../validate.js";
import { workspaceNow } from "../workspace-scope.js";

type Answer = { status: number; body: unknown; headers?: Record<string, string> };

interface ProjectRouteDeps {
  readonly data: string;
  readonly store: Pick<Store, "settings">;
  bodyOf(req: IncomingMessage): Promise<Json>;
  serverSecrets(): readonly string[];
  idempotent(req: IncomingMessage, path: string, body: Json, work: (origin?: RunOrigin) => Promise<Answer>): Promise<Answer>;
  assertLocalProjects(): Promise<void>;
}

export function projectRoutes({ data, store, bodyOf, serverSecrets, idempotent, assertLocalProjects }: ProjectRouteDeps) {
  async function list(res: ServerResponse) {
    await assertLocalProjects();
    const projects = await listProjects(store.settings, workspaceNow() ?? null);
    return send(res, 200, { projects }, { "cache-control": "no-store" });
  }

  async function create(req: IncomingMessage, res: ServerResponse) {
    await assertLocalProjects();
    const body = await bodyOf(req);
    const extra = unknownFields(body, BODY_FIELDS.createProject);
    if (extra.length) throw invalid(extra);
    const answer = await idempotent(req, "/projects", body, async () => {
      const project = await createProject(store, data, body, workspaceNow() ?? null);
      return {
        status: 201,
        body: project,
        headers: { location: `/v2/projects/${encodeURIComponent(project.id)}`, "cache-control": "no-store" },
      };
    });
    return send(res, answer.status, answer.body, answer.headers);
  }

  async function get(res: ServerResponse, id: string) {
    await assertLocalProjects();
    const project = await getProject(store.settings, id, workspaceNow() ?? null);
    if (!project) throw new ApiError("not_found", `no project ${id}`);
    return send(res, 200, project, { "cache-control": "no-store" });
  }

  async function files(res: ServerResponse, id: string) {
    await assertLocalProjects();
    const workspace = workspaceNow() ?? null;
    const project = await getProject(store.settings, id, workspace);
    if (!project) throw new ApiError("not_found", `no project ${id}`);
    const ws = await openProjectWorkspace(data, project.slug, workspace, false);
    const walked = ws ? await listFiles(ws, FILE_LIST_CAP) : { files: [], deep: false };
    return send(res, 200, { project_id: project.id, ...fileListOf(walked.files, walked.deep) }, { "cache-control": "no-store" });
  }

  async function readFile(req: IncomingMessage, res: ServerResponse, url: URL, id: string, rawPath: string) {
    await assertLocalProjects();
    const workspace = workspaceNow() ?? null;
    const project = await getProject(store.settings, id, workspace);
    if (!project) throw new ApiError("not_found", `no project ${id}`);
    const rel = safeProjectPath(decodedPath(rawPath));
    const ws = await openProjectWorkspace(data, project.slug, workspace, false);
    if (!ws) throw new ApiError("not_found", "no such file");
    const cut = url.searchParams.get("cut");
    if (cut !== null && cut !== "server" && cut !== "run") {
      throw new ApiError("bad_request", 'cut is "server" or "run", or absent');
    }
    if (cut !== null) {
      const entry = await entryAt(ws, rel);
      if (!entry || entry.kind !== "file") throw new ApiError("not_found", "no such file");
      if (entry.unreadable) throw new ApiError("system_file_forbidden", "This server may not read this file.");
      if (!cutsAsText(typeOf(rel))) throw new ApiError("unsupported_media_type", "Only text files can be read cut.");
      if (entry.size > RUN_FILE_CUT_MAX) throw new ApiError("payload_too_large", `A cut read takes files up to ${RUN_FILE_CUT_MAX} bytes.`);
      const bytes = entry.size === 0 ? new Uint8Array(0) : await ws.read(rel, { offset: 0, length: entry.size });
      const shown = await projectFileUnderCut({ rel, bytes }, () => Promise.resolve({ values: [...serverSecrets()] }), cutFileText);
      if ("notText" in shown) throw new ApiError("unsupported_media_type", `That file is not text (${shown.notText}).`);
      if ("withheld" in shown) throw new ApiError("forbidden", shown.withheld);
      res.writeHead(200, {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        ...(shown.cut ? { "x-agentrun-cut": "true" } : {}),
      });
      return void res.end(shown.text);
    }
    return sendWorkspaceFile(req, res, url, ws, rel, "the project");
  }

  return { list, create, get, files, readFile };
}
