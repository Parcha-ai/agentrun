import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { type AttachHandover, attachHandshakeOk, type attachRoute } from "../agent-attach.js";
import type { OpenViewers } from "../browser-live.js";
import { type AttachRoutes, denyAttach } from "../computer-attach.js";
import { abortOnClose } from "../http-reply.js";
import { openRunStatus } from "../runs-over-store.js";
import { type Runs, StoreLaunchMissing } from "../store/store.js";
import { ID, isObject } from "../validate.js";
import { WORKSPACE, WORKSPACE_HEADER } from "../workspace-scope.js";

type PanePath = NonNullable<ReturnType<typeof attachRoute>>;

interface AttachUpgradeDeps {
  readonly attach: Pick<AttachRoutes, "upgrade">;
  readonly viewers: Pick<OpenViewers, "watch">;
  readonly runs: Pick<Runs, "workspace" | "launch">;
  readonly stopping: Pick<AbortController, "signal">;
  readonly closing: boolean;
  bearer(header: string | undefined, req: IncomingMessage): boolean;
  /** Whether the request's bearer is a server token (AGENTRUN_TOKENS), not a console key or session. */
  serverToken(req: IncomingMessage): boolean;
  authFailed(route: string, reason: string): void;
  workspaceRequired(req: IncomingMessage): boolean;
  canNameWorkspace(req: IncomingMessage): boolean;
  pane(runId: string, cli: PanePath[2], signal: AbortSignal): Promise<AttachHandover | undefined>;
  runOver(runId: string): Promise<boolean>;
  proxy(req: IncomingMessage, socket: Duplex, head: Buffer, handover: AttachHandover, runId: string, piped: () => void): void;
}

// The backend checks the person's write access. Check the run's workspace before reading its launch, and the
// launch's CLI before paneAttach can open a live handover or wake a parked pane.
async function paneInWorkspace(runs: AttachUpgradeDeps["runs"], workspace: string, runId: string, cli: PanePath[2]): Promise<boolean> {
  if ((await runs.workspace(runId)) !== workspace) return false;
  const launch = await runs.launch(runId).catch((error: unknown) => {
    if (error instanceof StoreLaunchMissing) return undefined;
    throw error;
  });
  return isObject(launch?.body) && launch.body.pane === cli;
}

export function attachUpgradeRoutes(deps: AttachUpgradeDeps) {
  const { attach, viewers, stopping, bearer, authFailed, workspaceRequired, canNameWorkspace, pane, runOver, proxy } = deps;
  return {
    paneUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, raw: string, agentAttach: PanePath, deny: (status: string) => void) {
      const [, runId, cli] = agentAttach;
      if (!ID.test(runId)) return deny("404 Not Found");
      if (!bearer(req.headers.authorization, req)) return (authFailed(raw, "agent_attach"), deny("401 Unauthorized"));
      const workspace = req.headers[WORKSPACE_HEADER];
      if (workspace === undefined) {
        if (workspaceRequired(req)) return deny("403 Forbidden");
      } else if (!canNameWorkspace(req) || typeof workspace !== "string" || !WORKSPACE.test(workspace)) return deny("403 Forbidden");
      // The handshake the session will be sent, before anything is read or woken: one it would refuse opens no turn.
      if (!attachHandshakeOk(req)) return deny("400 Bad Request");
      let piping = false;
      void (async () => {
        // A parked pane is woken, and its session waited for, while the socket stays open: not past the client's end (its
        // FIN alone leaves the socket half open, never closed) or the server's stop.
        const gone = abortOnClose(socket);
        socket.once("end", () => gone.abort());
        const signal = AbortSignal.any([gone.signal, stopping.signal]);
        if (workspace !== undefined) {
          if (!(await paneInWorkspace(deps.runs, workspace, runId, cli))) return deny("403 Forbidden");
          if (signal.aborted) return void socket.destroy();
        }
        // Every attach CLI's session, before a parked pane is woken: the start's and the join's rule (openRunStatus).
        if (!deps.serverToken(req)) {
          const refused = await openRunStatus(deps.runs, runId);
          if (refused) return deny(refused);
          if (signal.aborted) return void socket.destroy();
        }
        const handover = await pane(runId, cli, signal);
        if (!handover) return deny("404 Not Found");
        if (socket.destroyed || deps.closing) return void socket.destroy();
        viewers.watch(socket, async () => !(await runOver(runId)));
        proxy(req, socket, head, handover, runId, () => { piping = true; });
      })().catch(() => (piping ? void socket.destroy() : deny("500 Internal Server Error")));
      return;
    },

    machineUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, raw: string, mode?: "embedded") {
      return attach.upgrade(req, socket, head, (status, words, headers) => {
        if (status.startsWith("401")) authFailed(raw, "attach_token");
        denyAttach(socket, status, words, headers);
      }, mode);
    },
  };
}
