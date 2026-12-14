// The MCP endpoint's disk tools call the workspace routes (routes/workspace.ts) with the caller's token.
// The routes decide which files the caller can read, write or delete. Only POST /v2/workspace/disk makes a disk.
import { ApiError } from "./errors.js";
import { type CodeApi, codeTools } from "./mcp-code.js";
import { ArgumentError, fileResult, fileSchema, id, json, MAX_TEXT, optionalText, output, ownResult, READ, resultOf, routed, text, type Tool, WRITE } from "./mcp-tool.js";
import type { Json } from "./validate.js";

export const DISK_INSTRUCTIONS =
  "disks_list shows the workspace's disk and each agent's folder. Use disks_files to list files and disks_read to read one, including in a pane's folder, and disks_write or disks_delete only under desk/ and agents/<agent>/. disks_code runs a script over all of them in one call (disks_search shows its typed API).";

const DISK = "/workspace/disk";
const FILES = `${DISK}/files`;
const fileRoute = (path: string) => `${FILES}/${path.split("/").map(id).join("/")}`;
const PATH = { type: "string", minLength: 1, description: "A file path from the disk's root, as disks_files lists it." };
const CHANGE = { ...WRITE, destructiveHint: true, idempotentHint: true };

const string = { type: "string" };
const object = (properties: Json) => ({ type: "object", properties, required: Object.keys(properties) });
const agent = object({ agent_id: string, folder: string, instructions: string });
const disk = object({
  disk_id: string, pending: { type: "boolean" }, folders: { type: "array", items: string },
  desk: string, agents: { type: "array", items: agent },
});
/** A file as the list and a write show it (run-files.ts viewOf). */
const file = {
  type: "object", required: ["path", "size_bytes", "modified_at", "content_type"],
  properties: { path: string, size_bytes: { type: "integer", minimum: 0 }, modified_at: string, content_type: { type: ["string", "null"] }, unreadable: { const: true } },
};

/** The disk tools' code mode: disks_search answers the typed `disks` API, disks_code runs a script over it. A disk call
 *  holds nothing billed, so the answer names nothing left held. */
export const DISKS_API: CodeApi = {
  prefix: "disks_", binding: { name: "disks", owner: "the disks API", members: "calls" },
  search: "disks_search", code: "disks_code",
  searchTitle: "Search the disks API", codeTitle: "Run a script over the workspace disk",
  example: '`await disks.files({under: "desk"})`, `disks.read({path})`, `disks.write({path, content})`',
  pythonExample: '`await disks.read(path="desk/AGENTS.md")`',
  queryExample: '"read a file", "list a folder"',
};

/** The disk tools: the route tools, then disks_search and disks_code over them. */
export function diskTools(): Tool[] {
  const calls = diskRouteTools();
  return [...calls, ...codeTools(calls, DISKS_API)];
}

export function diskRouteTools(): Tool[] {
  return [
    {
      name: "disks_list", title: "Show the workspace disk", annotations: READ,
      description: "Shows the workspace's disk and each agent's folder. Make the disk with POST /v2/workspace/disk or agentrun fs setup.",
      docs: "GET /v2/workspace/disk gives the disk_id, whether the disk is still pending, its folders and each agent's instructions file. With no disk yet this tool answers not_found. It never makes a disk.",
      inputSchema: object({}),
      outputSchema: output(object({ on: { type: "boolean" }, workspace_disk: disk })),
      run: async (_args, context) => {
        const answer = await context.call({ method: "GET", path: DISK });
        if (answer.status >= 400 || answer.tooBig) return resultOf(answer);
        const view = json(answer);
        // The view says null where the file routes say not_found. Give the caller the same next step for both.
        if (view.workspace_disk === null) {
          const error = new ApiError("not_found", "This workspace has no disk yet. Make it with POST /v2/workspace/disk (agentrun fs setup).");
          return ownResult(error.body(context.requestId), true);
        }
        return ownResult(view);
      },
    },
    {
      name: "disks_files", title: "List files on the workspace disk", annotations: READ,
      description: "Lists files under desk/ and agents/, or under one folder you name, including a pane's wt/<pane>.",
      docs: "GET /v2/workspace/disk/files lists desk/ first, then agents/, each by path. A list cut at 2,000 files or 16 folders deep says truncated. Give under to list a smaller folder. Paths are from the disk's root.",
      inputSchema: { type: "object", properties: { under: { type: "string", minLength: 1, description: "A folder from the disk's root, such as wt/<pane>." } } },
      outputSchema: output(object({ files: { type: "array", items: file }, complete: { type: "boolean" }, truncated: { type: "boolean" } })),
      run: routed((args) => {
        const under = optionalText(args, "under");
        return { method: "GET", path: FILES, ...(under === undefined ? {} : { query: { under } }) };
      }),
    },
    {
      name: "disks_read", title: "Read a file on the workspace disk", annotations: READ,
      description: `Reads up to ${MAX_TEXT >> 10} KiB of text from any folder. For a binary file it gives the type, size and download URL.`,
      docs: "GET /v2/workspace/disk/files/{path} reads one file. When truncated is true or text is null (a binary file), download the whole file at url with the token.",
      inputSchema: object({ path: PATH }),
      outputSchema: output(fileSchema()),
      run: async (args, context) => {
        const path = text(args, "path");
        return fileResult(context, fileRoute(path), path);
      },
    },
    {
      name: "disks_write", title: "Write a file on the workspace disk", annotations: CHANGE,
      description: "Creates or replaces a UTF-8 text file under desk/ or agents/<agent>/ only. The MCP request body limit is 1 MiB.",
      docs: "PUT /v2/workspace/disk/files/{path} writes the whole file, including empty text. Of two writes at once the last wins. The answer describes the file as disks_files lists it.",
      inputSchema: object({ path: PATH, content: { type: "string", description: "The full text to write." } }),
      outputSchema: output(file),
      late: () => "Call disks_read with the same path to check what was written.",
      run: routed((args) => {
        const path = text(args, "path");
        const content = args.content;
        if (typeof content !== "string") throw new ArgumentError("content", content === undefined ? "missing" : "wrong_type", "content is the file's text");
        return { method: "PUT", path: fileRoute(path), body: { content } };
      }),
    },
    {
      name: "disks_delete", title: "Delete a file on the workspace disk", annotations: CHANGE,
      description: "Deletes one file under desk/ or agents/<agent>/ only. A folder is refused.",
      docs: "DELETE /v2/workspace/disk/files/{path} removes one file. A second delete answers not_found. A folder is invalid_file_path.",
      inputSchema: object({ path: PATH }),
      outputSchema: output(object({ path: string, deleted: { const: true } })),
      late: () => "Call disks_read with the same path to check whether the file is gone.",
      run: async (args, context) => {
        const path = text(args, "path");
        const answer = await context.call({ method: "DELETE", path: fileRoute(path) });
        return answer.status === 204 ? ownResult({ path, deleted: true }) : resultOf(answer);
      },
    },
  ];
}
