import type { IncomingMessage, ServerResponse } from "node:http";
import type { Context } from "@earendil-works/chord/context";
import { BODY_FIELDS } from "../body-fields.js";
import { browserHandBack, handBackTarget } from "../browser-commands.js";
import type { ComputerCallStore, JournalEntry } from "../computer-commands.js";
import { computerRoute } from "../computer-routes.js";
import { ApiError, invalid } from "../errors.js";
import { type Json, unknownFields } from "../validate.js";
import { VIEWER_PARAM } from "../viewer-credential.js";

interface RunComputerDeps {
  readonly store: ComputerCallStore;
  readonly ctx: Context;
  readonly apiOnly: boolean | undefined;
  readonly publicUrl: string | undefined;
  needRun(id: string): Promise<{ id: string }>;
  bodyOf(req: IncomingMessage): Promise<Json>;
  entriesFor(id: string): Promise<readonly JournalEntry[]>;
  runOver(id: string): Promise<boolean>;
  viewerLink(id: string): Promise<{ viewer: string } | undefined>;
  mint(id: string, now: number): { credential: string; expiresAt: number };
  send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string>): void;
}

export function runComputerRoutes(deps: RunComputerDeps) {
  const { store, ctx, needRun, bodyOf, entriesFor, runOver, viewerLink, mint, send } = deps;
  return {
    async handBackRunBrowser(req: IncomingMessage, res: ServerResponse, id: string) {
      // The owner's answer to the agent's ask for them in its browser (browser-commands.ts): the first answer wins, the same
      // one again is that answer, a different one is 409; an ask past its expiry has `expired`. A hand-over command row the
      // runner reads and applies.
      const run = await needRun(id);
      const body = await bodyOf(req);
      const issues = unknownFields(body, BODY_FIELDS.handBackRunBrowser);
      if (body.outcome !== "done" && body.outcome !== "cancelled") issues.push({ field: "outcome", reason: body.outcome === undefined ? "missing" : "not_an_option", message: "outcome is done or cancelled" });
      if (issues.length) throw invalid(issues);
      // The ask this answer targets, read over the run's hand-over entries and the hand-back commands before this write;
      // browserHandBack writes the answer (its not_found and handoff_answered words, with details.outcome, as the console
      // and tests read them), then lets the lowest-id command win, re-reading the journal for a live view's own give.
      const entries = await entriesFor(run.id);
      const target = handBackTarget(entries, await store.commands(run.id, 0));
      const answered = await browserHandBack(store, run.id, body.outcome as "done" | "cancelled", target, Date.now(), async () => await entriesFor(run.id));
      return send(res, 200, { outcome: answered.outcome }, { "cache-control": "no-store" });
    },

    async control(req: IncomingMessage, res: ServerResponse, id: string, name: "takeOverRunComputer" | "handBackRunComputer") {
      // The owner's take-over of a run's desktop or phone, and the hand-back for every kind (computer-routes.ts), over the
      // store: the hold is the run's journal, a take-over and a hand-back are command rows its runner applies; a browser's
      // hand-back is the browser's own answer row, as POST .../browser/hand-back writes it.
      const run = await needRun(id);
      const answer = await computerRoute(name, run.id, await bodyOf(req), store, { context: ctx });
      return send(res, 200, answer, { "cache-control": "no-store" });
    },

    async createRunComputerViewer(req: IncomingMessage, res: ServerResponse, id: string) {
      // A viewer credential for the run's live view (viewer-credential.ts), for an API-only server's backend to hand its
      // user: a link on the public address to the run's open viewer, the credential in its query, the viewer's own token
      // in its fragment. A server with no backend in between has an owner who opens the view in the console: not here.
      if (!deps.apiOnly) throw new ApiError("not_found", "A run's viewer link is minted on an API-only server alone (AGENTRUN_API_ONLY=1): here its owner opens the live view in the console.");
      const run = await needRun(id);
      const body = await bodyOf(req);
      const issues = unknownFields(body, BODY_FIELDS.createRunComputerViewer);
      if (issues.length) throw invalid(issues);
      if (!deps.publicUrl) throw new ApiError("unsupported_here", "A run's viewer link is on this server's public address, and AGENTRUN_PUBLIC_URL is unset: set it to the address your users' browsers open this server at.");
      if (await runOver(run.id)) throw new ApiError("computer_not_live", "This run has ended: its computer has no live view.");
      const link = await viewerLink(run.id);
      if (link === undefined) throw new ApiError("computer_not_live", "This run's computer has no live view open now: ask again once GET /v2/runs/{run_id}/computer reads live.");
      const { credential, expiresAt } = mint(run.id, Date.now());
      const [path, fragment] = link.viewer.split("#");
      const minted = `${deps.publicUrl.replace(/\/+$/, "")}${path}?${VIEWER_PARAM}=${credential}${fragment === undefined ? "" : `#${fragment}`}`;
      return send(res, 201, { url: minted, expires_at: new Date(expiresAt).toISOString() }, { "cache-control": "no-store" });
    },
  };
}
