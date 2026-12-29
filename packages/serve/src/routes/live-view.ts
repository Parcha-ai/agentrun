import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { familyReaches, type LiveFamily, type LiveHandover, type OpenViewers, serveViewerFile } from "../browser-live.js";
import { ApiError } from "../errors.js";
import { byOwnerSession, heldSessions, ownOrigin } from "../page.js";
import { ID } from "../validate.js";
import { viewerCookie, viewerCredentialOf } from "../viewer-credential.js";

interface LiveViewDeps {
  readonly apiOnly: boolean | undefined;
  readonly closing: boolean;
  readonly publicOrigin: string | undefined;
  readonly viewers: Pick<OpenViewers, "watch">;
  authFailed(route: string, reason: string): void;
  needRun(id: string): Promise<unknown>;
  credentialFor(id: string, credential: string, now: number): boolean;
  ownerSignedIn(req: IncomingMessage): boolean;
  sessionValid(value: string): boolean;
  runOver(id: string): Promise<boolean>;
  /** Why a live view's socket is refused the owner's session (runs-over-store.ts openRunStatus): its run's computer has
   *  open egress, which a server token alone drives, or its launch cannot be read now. Undefined: it may go on. */
  openRunStatus(id: string): Promise<string | undefined>;
  moment(id: string): Promise<{ readonly id: string } | undefined>;
  viewerFor(id: string, rest: string): Promise<LiveHandover | undefined>;
  viewerById(id: string, viewer: string): Promise<LiveHandover | undefined>;
  proxy(req: IncomingMessage, socket: Duplex, head: Buffer, handover: LiveHandover, rest: string, piped: () => void, id: string): void;
}

const viewerPage = (handover: LiveHandover) => (handover.kind ?? "browser") === "browser" ? "browser" : "computer";
const missingView = (runId: string, family: LiveFamily) => new ApiError("not_found", `this run's ${family} has no live view at that address`);

export function liveViewRoutes(deps: LiveViewDeps) {
  const { viewers, authFailed, needRun, credentialFor, ownerSignedIn, sessionValid, runOver, moment, viewerFor, viewerById, proxy } = deps;

  /**
   * Whether an API-only server lets this request into run `runId`'s live view, its page and files or (socket) its
   * WebSocket: from the public address alone (a page navigation may send no Origin; a socket always sends one), with the
   * viewer credential its backend minted for this run (viewer-credential.ts), not expired, its run not ended (read from
   * the store each time: its revocation). The credential, or the refusal and its authFailed reason.
   */
  async function liveAdmits(req: IncomingMessage, runId: string, { socket }: { socket: boolean }): Promise<{ credential: string } | { reason: string; error: ApiError }> {
    const sent = req.headers.origin?.toLowerCase();
    if (sent === undefined ? socket : sent !== deps.publicOrigin) {
      return { reason: "live_view_origin", error: new ApiError("forbidden", "a run's live view here is opened on this server's public address (AGENTRUN_PUBLIC_URL) alone") };
    }
    const credential = viewerCredentialOf(req);
    if (credential === undefined) return { reason: "no_credential", error: new ApiError("unauthenticated", "a run's live view here takes the viewer link its backend minted (POST /v2/runs/{run_id}/computer/viewer)") };
    if (!credentialFor(runId, credential, Date.now()) || (await runOver(runId))) {
      return { reason: "viewer_credential", error: new ApiError("forbidden", "this viewer link is expired, for another run, or its run has ended: ask for a new one") };
    }
    return { credential };
  }

  /** A run's live viewer's page and files (browser-live.ts, /v2/runs/{id}/computer/live/*): the owner's signed-in page
   *  alone, GET or HEAD, for a viewer the run's live process has handed over. The bytes are this server's own copy of pi-browser's viewer, never the run's port's:
   *  only the viewer's WebSocket reaches the run. */
  async function liveRoute(req: IncomingMessage, res: ServerResponse, runId: string, family: LiveFamily, rest: string): Promise<void> {
    if (req.method !== "GET" && req.method !== "HEAD") throw new ApiError("method_not_allowed", `${req.method} is not a method of a run's live view`, {}, { allow: "GET, HEAD" });
    if (deps.apiOnly) {
      // API-only: no owner here (liveAdmits). The page's answer sets the credential as the cookie its files and socket carry.
      const admitted = await liveAdmits(req, runId, { socket: false });
      if ("error" in admitted) {
        authFailed(`/v2/runs/${runId}/${family}/live`, admitted.reason);
        throw admitted.error;
      }
      const handover = await viewerFor(runId, rest);
      if (handover === undefined) throw missingView(runId, family);
      res.setHeader("set-cookie", viewerCookie(req, runId, admitted.credential));
      return serveViewerFile(req, res, rest, viewerPage(handover));
    }
    if (!byOwnerSession(req)) {
      authFailed(`/v2/runs/${runId}/${family}/live`, req.headers.authorization === undefined ? "no_credential" : `${family}_without_session`);
      throw req.headers.authorization === undefined ? new ApiError("unauthenticated", `a run's live ${family} view takes the owner's password sign-in in the console`) : new ApiError("forbidden", `a run's live ${family} view takes the owner's password sign-in in the console, never a token`);
    }
    await needRun(runId);
    // The run's live viewer from the store (the runner's browser/computer tool wrote it under its claim; liveViewerFor picks
    // a named viewer's handover or the run's open one). None for a run no runner holds. A /computer/live path reaches a viewer of every kind (the link GET /computer gives, a browser's among
    // them), a /browser/live path a browser's alone (familyReaches).
    const handover = await viewerFor(runId, rest);
    if (handover === undefined || !familyReaches(family, handover)) throw missingView(runId, family);
    // A desktop's or a phone's viewer gets the computer viewer's page (computer-viewer.ts), a browser's pi-browser's.
    await serveViewerFile(req, res, rest, viewerPage(handover));
  }

  function upgradeViewer(req: IncomingMessage, socket: Duplex, head: Buffer, raw: string, viewing: RegExpExecArray | null, deny: (status: string) => void): void {
    if (!viewing || !ID.test(viewing[1]!) || !/^\/v\/[A-Za-z0-9_-]{22}\/ws$/.test(viewing[3]!)) return deny("404 Not Found");
    // A browser always sends its page's origin on a WebSocket, which no other page's script can forge: this server's own
    // (as this request reaches it, or its public address, which a TLS proxy that rewrites Host or drops
    // X-Forwarded-Proto leaves as the only one the owner's page has), and the owner signed in, or nothing. API-only:
    // liveAdmits, above.
    if (!deps.apiOnly) {
      const sent = String(req.headers.origin ?? "").toLowerCase();
      if (sent === "" || (sent !== ownOrigin(req) && sent !== deps.publicOrigin)) return (authFailed(raw, "live_view_origin"), deny("403 Forbidden"));
      if (!ownerSignedIn(req)) return (authFailed(raw, "live_view_without_session"), deny("401 Unauthorized"));
    }
    // Once the run's WebSocket is piped to this socket, a failure here only ends it: an HTTP line would land mid-stream.
    let piping = false;
    void (async () => {
      if (deps.apiOnly) {
        const admitted = await liveAdmits(req, viewing[1]!, { socket: true });
        if ("error" in admitted) return (authFailed(raw, admitted.reason), deny(admitted.error.code === "unauthenticated" ? "401 Unauthorized" : "403 Forbidden"));
      }
      // A viewer drives the computer once taken over: on a run whose computer has open egress, not the owner's session's to
      // open (runs-over-store.ts openRunStatus). API-only, a viewer credential is minted by a server token alone (POST
      // computer/viewer, routeOf's OPEN_RUN_DRIVES), so it needs no check here.
      if (!deps.apiOnly) {
        const refused = await deps.openRunStatus(viewing[1]!);
        if (refused) return deny(refused);
      }
      const run = ID.test(viewing[1]!) ? await moment(viewing[1]!) : undefined;
      // The run's live viewer from the store (the runner's browser/computer tool wrote it under its claim): none for a run no
      // runner holds. A /computer/live socket reaches a viewer of every kind, a
      // /browser/live socket a browser's alone (familyReaches), as the page does.
      const viewerHandover = run ? await viewerById(run.id, viewing[3]!.slice(3, -3)) : undefined;
      const handover = viewerHandover !== undefined && familyReaches(viewing[2] as LiveFamily, viewerHandover) ? viewerHandover : undefined;
      if (!handover) return deny("404 Not Found");
      // Gone during the lookup, or the server is closing and has ended its viewers, or is about to.
      if (socket.destroyed || deps.closing) return void socket.destroy();
      // Checked again after the lookup, then for as long as the socket is open: the sessions that let it in, and no other.
      // API-only: the credential's run not ended, read from the store (its revocation); its expiry bounds the opening alone.
      if (deps.apiOnly) viewers.watch(socket, async () => !(await runOver(run!.id)));
      else {
        const held = heldSessions(req);
        const admitted = () => held.some((value) => sessionValid(value));
        if (!admitted()) return deny("401 Unauthorized");
        viewers.watch(socket, admitted);
      }
      proxy(req, socket, head, handover, viewing[3]!, () => { piping = true; }, run!.id);
    })().catch(() => (piping ? void socket.destroy() : deny("500 Internal Server Error")));
  }

  return { liveRoute, upgradeViewer };
}
