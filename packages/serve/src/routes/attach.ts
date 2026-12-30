import type { IncomingMessage } from "node:http";
import { WAKE_HEADER } from "../idle-pause.js";
import type { Duplex } from "node:stream";
import type { AttachHandover, attachRoute } from "../agent-attach.js";
import type { OpenViewers } from "../browser-live.js";
import { type AttachRoutes, denyAttach } from "../computer-attach.js";
import { ApiError } from "../errors.js";
import { abortOnClose } from "../http-reply.js";
import { PANE_UNCHECKED } from "../message-check.js";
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
  pane(runId: string, cli: PanePath[2], signal: AbortSignal, wake?: boolean): Promise<AttachHandover | undefined>;
  /** Whether the run is a Codex-harness run with no pane, whose own session takes the TUI (agent-attach.ts harnessAttach). */
  harnessRun(runId: string, cli: PanePath[2]): Promise<boolean>;
  /** Whether panes are on (the experiment, AGENTRUN_EXPERIMENTAL_CODEX_TUI): off, a pane run is answered as a missing one. */
  panes(): boolean;
  /** Why `cli`'s harness is not one this server offers now, as a message to the run is refused (refuseHarness), else none. */
  harnessOff(cli: PanePath[2]): Promise<string | undefined>;
  runOver(runId: string): Promise<boolean>;
  /** Why a parked run has no session to attach to now, in words for the person: paused idle, or at its cap. None otherwise. */
  standsStill(runId: string): Promise<string | undefined>;
  /** Whether the attach names a person (AgentRun-Caller) it may not: on anything but a server token, or in no shape the
   *  HTTP routes take (request-headers.ts) or the session can be told (run-caller.ts SESSION_CALLER). */
  callerRefused(req: IncomingMessage): boolean;
  /** Whether the run works on a computer that belongs to a person who is not the attach's (workspace/owned-computers.ts). */
  othersComputer(req: IncomingMessage, runId: string): Promise<boolean>;
  /** Whether the attach is a member's (message-check.ts memberAttach) on a server behind a launch hook's host. */
  member(req: IncomingMessage): boolean;
  /** The status an attach is refused in before its run is read, under the message check: a member's unless each of their
   *  turns is checked and the check's host answers now, and any attach while the check is on and a runner that writes a
   *  client's turns unchecked is live; undefined where none is, and the attach keeps this route's rule. */
  messageGate(req: IncomingMessage): Promise<string | undefined>;
  proxy(req: IncomingMessage, socket: Duplex, head: Buffer, handover: AttachHandover, runId: string, piped: () => void): void;
}

// The backend checks the person's write access. Check the run's workspace before reading its launch, and the
// launch's CLI before paneAttach can open a live handover or wake a parked pane.
async function paneInWorkspace(runs: AttachUpgradeDeps["runs"], workspace: string, runId: string, cli: PanePath[2], { harnessRun, panes }: Pick<AttachUpgradeDeps, "harnessRun" | "panes">): Promise<boolean> {
  if ((await runs.workspace(runId)) !== workspace) return false;
  const launch = await runs.launch(runId).catch((error: unknown) => {
    if (error instanceof StoreLaunchMissing) return undefined;
    throw error;
  });
  return isObject(launch?.body) && ((panes() && launch.body.pane === cli) || (launch.body.pane === undefined && (await harnessRun(runId, cli))));
}

/** Whether run `runId`'s launch names a pane (AGENTRUN_EXPERIMENTAL_CODEX_TUI): its session is a terminal's. */
async function paneSession(runs: AttachUpgradeDeps["runs"], runId: string): Promise<boolean> {
  const launch = await runs.launch(runId).catch((error: unknown) => {
    if (error instanceof StoreLaunchMissing) return undefined;
    throw error;
  });
  return isObject(launch?.body) && launch.body.pane !== undefined;
}

export function attachUpgradeRoutes(deps: AttachUpgradeDeps) {
  const { attach, viewers, stopping, bearer, authFailed, workspaceRequired, canNameWorkspace, pane, runOver, proxy } = deps;
  return {
    paneUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, raw: string, agentAttach: PanePath, deny: (status: string, code?: string, message?: string) => void) {
      const [, runId, cli] = agentAttach;
      if (!ID.test(runId)) return deny("404 Not Found");
      if (!bearer(req.headers.authorization, req)) return (authFailed(raw, "agent_attach"), deny("401 Unauthorized"));
      const workspace = req.headers[WORKSPACE_HEADER];
      if (workspace === undefined) {
        if (workspaceRequired(req)) return deny("403 Forbidden");
      } else if (!canNameWorkspace(req) || typeof workspace !== "string" || !WORKSPACE.test(workspace)) return deny("403 Forbidden");
      // The person is the one the probe asks about and the session is told, read once by the same rule: one that could not
      // be told is refused before either.
      if (deps.callerRefused(req)) return deny("400 Bad Request");
      let piping = false;
      void (async () => {
        // A parked pane is woken, and its session waited for, while the socket stays open: not past the client's end (its
        // FIN alone leaves the socket half open, never closed) or the server's stop.
        const gone = abortOnClose(socket);
        socket.once("end", () => gone.abort());
        const signal = AbortSignal.any([gone.signal, stopping.signal]);
        // A member attaches only while each of their turns goes to the message check's host first, and it answers; and,
        // with the check on, no one attaches while a runner that would not check their turns is live: before the run is
        // read or a parked pane is woken.
        const gated = await deps.messageGate(req);
        if (gated) return deny(gated);
        if (signal.aborted) return void socket.destroy();
        if (workspace !== undefined) {
          if (!(await paneInWorkspace(deps.runs, workspace, runId, cli, deps))) return deny("403 Forbidden");
          if (signal.aborted) return void socket.destroy();
        } else if (!deps.panes() && !(await deps.harnessRun(runId, cli))) return deny("404 Not Found");
        // A pane session's turns go to its terminal, which no check reads: a member, admitted above only while the check
        // is on, never attaches to one (PANE_UNCHECKED). Read after the workspace's check, so another's run says nothing.
        if (deps.member(req) && (await paneSession(deps.runs, runId))) return deny("403 Forbidden", PANE_UNCHECKED);
        if (signal.aborted) return void socket.destroy();
        // Whoever attaches types into the session: on a person's computer, that person alone.
        if (await deps.othersComputer(req, runId)) return deny("403 Forbidden");
        if (signal.aborted) return void socket.destroy();
        // Every attach CLI's session, before a parked pane is woken: the start's and the join's rule (openRunStatus).
        if (!deps.serverToken(req)) {
          const refused = await openRunStatus(deps.runs, runId);
          if (refused) return deny(refused);
          if (signal.aborted) return void socket.destroy();
        }
        // A run whose harness this server no longer offers takes no turn, as it takes no message (409 harness_not_allowed).
        if (await deps.harnessOff(cli)) return deny("409 Conflict");
        if (signal.aborted) return void socket.destroy();
        const handover = await pane(runId, cli, signal, req.headers[WAKE_HEADER] !== undefined);
        if (!handover) {
          // Still a 404, as for a session not up yet; a run that stands still says so, for the CLI prints a refusal's words.
          const why = signal.aborted ? undefined : await deps.standsStill(runId).catch(() => undefined);
          return why === undefined ? deny("404 Not Found") : deny("404 Not Found", "not_found", why);
        }
        if (socket.destroyed || deps.closing) return void socket.destroy();
        // Held while the caller's credential still opens this server (a key revoked, a session signed out: closed within
        // LIVE_RECHECK_MS, the session's socket with it) and the run is not over.
        viewers.watch(socket, async () => bearer(req.headers.authorization, req) && !(await runOver(runId)));
        proxy(req, socket, head, handover, runId, () => { piping = true; });
      })().catch((error: unknown) => {
        if (piping) return void socket.destroy();
        // A wake refused for the runners that are there (paneAttach) is tried again later, as a request's 503 is.
        deny(error instanceof ApiError && error.code === "unavailable" ? "503 Service Unavailable" : "500 Internal Server Error");
      });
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
