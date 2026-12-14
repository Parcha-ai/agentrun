import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { ATTACH_PATH } from "@parcha/agentrun-computer";
import type { AttachRoutes } from "../computer-attach.js";
import { type ComputerRoutes, settingsComputerRoute } from "../computers.js";
import { ApiError } from "../errors.js";
import type { Json } from "../validate.js";
import { workspaceNow } from "../workspace-scope.js";

interface ComputerRouteDeps {
  readonly attach: Pick<AttachRoutes, "pair" | "daemon" | "createPairing" | "remove">;
  bodyOf(req: IncomingMessage): Promise<Json>;
  clientOf(req: IncomingMessage): string;
  authFailed(route: string, reason: string): void;
  send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string>): void;
  computersOf(): ComputerRoutes;
  boxesAgain(): Promise<void>;
  linkOrigin(req: IncomingMessage): string;
  running(origin: string): Promise<{ runs: Record<string, unknown>[] }>;
}

export function computerHttpRoutes({
  attach, bodyOf, clientOf, authFailed, send, computersOf, boxesAgain, linkOrigin, running,
}: ComputerRouteDeps) {
  return {
    async pairComputer(req: IncomingMessage, res: ServerResponse) {
      return send(res, 201, await attach.pair(await bodyOf(req), clientOf(req)), { "cache-control": "no-store" });
    },

    async getComputerDaemon(req: IncomingMessage, res: ServerResponse, url: URL, path: string) {
      const file = await attach.daemon(req.headers.authorization, url.searchParams.get("arch")).catch((error: unknown) => {
        if (error instanceof ApiError && error.status === 401) authFailed(`/v2${path}`, "machine_token");
        throw error;
      });
      const bytes = await readFile(file).catch(() => {
        throw new ApiError("unavailable", `this server has no computerd build at ${file}: run pnpm --filter @parcha/agentrun-computer run build:daemon where it runs`);
      });
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(bytes.length), "cache-control": "no-store", "x-content-type-options": "nosniff" });
      return void res.end(req.method === "HEAD" ? undefined : bytes);
    },

    async createPairing(res: ServerResponse) {
      return send(res, 201, await attach.createPairing(), { "cache-control": "no-store" });
    },

    attachComputer(): never {
      throw new ApiError("bad_request", `${ATTACH_PATH} is the attach WebSocket: a paired computer's driver dials it with Upgrade: websocket and its own token`);
    },

    async deleteComputer(res: ServerResponse, id: string) {
      await attach.remove(id);
      return void res.writeHead(204, { "cache-control": "no-store" }).end();
    },

    async listRunningComputers(req: IncomingMessage, res: ServerResponse) {
      const origin = linkOrigin(req);
      return send(res, 200, await running(origin), { "cache-control": "no-store" });
    },

    async settings(req: IncomingMessage, res: ServerResponse, name: "listComputers" | "saveComputerKeys" | "testComputer" | "listComputerChoices", id: string) {
      // Settings → Computers (computers.ts): the rules are the handler's; this sends its answer.
      const provider = name === "listComputers" ? undefined : id;
      const body = name === "saveComputerKeys" ? await bodyOf(req) : undefined;
      const controller = new AbortController();
      req.once("close", () => controller.abort());
      // A key save or removal reads the vendors' boxes again before it answers (boxesAgain), even one that failed part way.
      const answer = await settingsComputerRoute(computersOf(), name, { ...(provider !== undefined ? { provider } : {}), ...(body !== undefined ? { body } : {}), signal: controller.signal, scoped: workspaceNow() !== undefined }).finally(() => (name === "saveComputerKeys" ? boxesAgain() : undefined));
      return send(res, 200, answer, { "cache-control": "no-store" });
    },
  };
}
