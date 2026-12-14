import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { AttachHandover, attachRoute } from "../agent-attach.js";
import type { OpenViewers } from "../browser-live.js";
import { type AttachRoutes, denyAttach } from "../computer-attach.js";
import { ID } from "../validate.js";
import { WORKSPACE_HEADER } from "../workspace-scope.js";

type PanePath = NonNullable<ReturnType<typeof attachRoute>>;

interface AttachUpgradeDeps {
  readonly attach: Pick<AttachRoutes, "upgrade">;
  readonly viewers: Pick<OpenViewers, "watch">;
  readonly stopping: Pick<AbortController, "signal">;
  readonly closing: boolean;
  bearer(header: string | undefined, req: IncomingMessage): boolean;
  authFailed(route: string, reason: string): void;
  workspaceRequired(req: IncomingMessage): boolean | 0;
  pane(runId: string, cli: PanePath[2], signal: AbortSignal): Promise<AttachHandover | undefined>;
  runOver(runId: string): Promise<boolean>;
  proxy(req: IncomingMessage, socket: Duplex, head: Buffer, handover: AttachHandover, runId: string, piped: () => void): void;
}

export function attachUpgradeRoutes(deps: AttachUpgradeDeps) {
  const { attach, viewers, stopping, bearer, authFailed, workspaceRequired, pane, runOver, proxy } = deps;
  return {
    paneUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, raw: string, agentAttach: PanePath, deny: (status: string) => void) {
      if (!ID.test(agentAttach[1]!)) return deny("404 Not Found");
      if (!bearer(req.headers.authorization, req)) return (authFailed(raw, "agent_attach"), deny("401 Unauthorized"));
      // Not served in a workspace (workspace-scope.ts): a request that names one, or whose token must, is refused before
      // anything reads the run, so a tenant's token never reaches another tenant's pane.
      if (req.headers[WORKSPACE_HEADER] !== undefined || workspaceRequired(req)) return deny("403 Forbidden");
      const runId = agentAttach[1]!;
      let piping = false;
      void (async () => {
        // A parked pane is woken, and its session waited for, while the socket stays open: not past the client's end (its
        // FIN alone leaves the socket half open, never closed) or the server's stop.
        const gone = new AbortController();
        socket.once("close", () => gone.abort());
        socket.once("end", () => gone.abort());
        const handover = await pane(runId, agentAttach[2], AbortSignal.any([gone.signal, stopping.signal]));
        if (!handover) return deny("404 Not Found");
        if (socket.destroyed || deps.closing) return void socket.destroy();
        viewers.watch(socket, async () => !(await runOver(runId)));
        proxy(req, socket, head, handover, runId, () => { piping = true; });
      })().catch(() => (piping ? void socket.destroy() : deny("500 Internal Server Error")));
      return;
    },

    machineUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, raw: string) {
      return attach.upgrade(req, socket, head, (status, words, headers) => {
        if (status.startsWith("401")) authFailed(raw, "attach_token");
        denyAttach(socket, status, words, headers);
      });
    },
  };
}
