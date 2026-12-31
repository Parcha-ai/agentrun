import type { IncomingMessage, ServerResponse } from "node:http";
import type { Context } from "@earendil-works/chord/context";
import { BODY_FIELDS } from "../body-fields.js";
import { browserHandBack, handBackTarget } from "../browser-commands.js";
import type { JournalEntry } from "../computer-commands.js";
import { execRoute, sizedCall, valueOf } from "../computer-exec.js";
import { type HeldStore, heldRoute } from "../computer-held-routes.js";
import { portRoute } from "../computer-ports.js";
import { computerRoute } from "../computer-routes.js";
import { type ComputersDeps, execStarted, type HELD_OPERATIONS, heldComputersRoute, heldRunOf, refusePastCap, type RunRead, sizedOf } from "../computers-held.js";
import { heldSizeEnv } from "../computer-size.js";
import { MAX_PUSH_BYTES, pushAnswer } from "../computers-push.js";
import { ApiError, invalid } from "../errors.js";
import { DEFAULT_HARNESS } from "../harness.js";
import { decodeRouteParam } from "../http-request.js";
import type { Dispatch } from "../in-process.js";
import { isObject, type Json, unknownFields } from "../validate.js";
import { VIEWER_PARAM } from "../viewer-credential.js";

interface RunComputerDeps {
  readonly store: HeldStore & { readonly settings: ComputersDeps["walks"] };
  readonly heldComputers: ComputersDeps;
  readonly heldLiveUsage?: (req: IncomingMessage) => boolean;
  readonly ctx: Context;
  readonly sealKey: Buffer;
  readonly apiOnly: boolean | undefined;
  readonly publicUrl: string | undefined;
  needRun(id: string): Promise<{ id: string; harness?: string }>;
  refuseHarness(harness: string): Promise<void>;
  bytesOf(req: IncomingMessage, max: number): Promise<Buffer>;
  callFor(req: IncomingMessage, requestId: string): Dispatch;
  watchProcess(runId: string, labels: Record<string, string>, processId: string): void;
  bodyOf(req: IncomingMessage): Promise<Json>;
  entriesFor(id: string): Promise<readonly JournalEntry[]>;
  runOver(id: string): Promise<boolean>;
  viewerLink(id: string): Promise<{ viewer: string } | undefined>;
  mint(id: string, now: number): { credential: string; expiresAt: number };
  send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string>): void;
}

type HeldOperation = (typeof HELD_OPERATIONS)[number] | "callHeldComputer" | "execHeldComputer" | "pushHeldComputer" | "openHeldComputerPort";

function withinCap(run: RunRead): RunRead {
  refusePastCap(run, Date.now());
  return run;
}

export function runComputerRoutes(deps: RunComputerDeps) {
  const { store, ctx, needRun, bodyOf, entriesFor, runOver, viewerLink, mint, send } = deps;
  const { refuseHarness, bytesOf, callFor, watchProcess } = deps;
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

    async heldRun(req: IncomingMessage, res: ServerResponse, id: string, name: "startRun" | "callRunComputer" | "releaseRunComputer") {
      // A call on a run's computer (the computer call channel) and a held computer's start and release
      // (computer-held-routes.ts), over the store: each a command row the run's runner applies.
      const run = await needRun(id);
      // A held run's agent on a harness this server does not offer (harness-allow.ts) is not started.
      if (name === "startRun") await refuseHarness(run.harness ?? DEFAULT_HARNESS);
      return send(res, 200, await heldRoute(name, run.id, await bodyOf(req), store, { context: ctx, sealKey: deps.sealKey }), { "cache-control": "no-store" });
    },

    async held(req: IncomingMessage, res: ServerResponse, url: URL, id: string, second: string | undefined, name: HeldOperation) {
      // The held computers (computers-held.ts): each the routes above, called in process as this caller.
      const call = callFor(req, String(res.getHeader("x-request-id") ?? ""));
      // A protocol call on computer `runId` through POST /runs/{id}/computer/call's own handler, as the owner's: its value.
      const callsOn = (runId: string) => async (method: string, params: Json): Promise<Json> => valueOf(method, await heldRoute("callRunComputer", runId, { method, params }, store, { context: ctx }));
      if (name === "openHeldComputerPort") {
        // A port through the computer's provider (computer-ports.ts), over the run's computer call channel. Its answer
        // carries the provider's token: never stored by a cache. Past the computer's cap, refused as a call is.
        const run = withinCap(await heldRunOf(call, id));
        return send(res, 200, await portRoute(store, id, run.run_id, await bodyOf(req)), { "cache-control": "no-store" });
      }
      if (name === "callHeldComputer") {
        // Only a computer POST /computers/held started; its call is POST /runs/{id}/computer/call's own handler, an
        // exec.run or process.start with the size the computer got as its env (computer-exec.ts sizedCall), as /exec's.
        const run = withinCap(await heldRunOf(call, id));
        const asked = await bodyOf(req);
        const answer = await heldRoute("callRunComputer", run.run_id, sizedCall(asked, heldSizeEnv(sizedOf(run), run.computer?.image)), store, { context: ctx, sealKey: deps.sealKey });
        // A process.start is kept as started as /exec's is, so the computer's release keeps its end (computers-held.ts
        // execStarted): killed and refused when that release began first.
        const started = isObject(asked) && asked.method === "process.start" && isObject(answer) && answer.ok === true && isObject(answer.value) ? answer.value.id : undefined;
        if (typeof started === "string") await execStarted(deps.heldComputers, run, started, callsOn(run.run_id));
        return send(res, 200, answer, { "cache-control": "no-store" });
      }
      if (name === "execHeldComputer") {
        // A command in the background (computer-exec.ts): its process.start sent through that same handler, as the owner's,
        // with the size the computer got as its env (computer-size.ts heldSizeEnv).
        const run = withinCap(await heldRunOf(call, id));
        const onComputer = callsOn(run.run_id);
        const started = await execRoute(onComputer, run.run_id, await bodyOf(req), heldSizeEnv(sizedOf(run), run.computer?.image));
        // Kept as started, so the computer's release keeps its end for its task and GET; killed and refused when that
        // release began first (computers-held.ts execStarted).
        if (typeof started.process_id === "string") {
          await execStarted(deps.heldComputers, run, started.process_id, onComputer);
          watchProcess(run.run_id, run.labels ?? {}, started.process_id);
        }
        return send(res, 200, started, { "cache-control": "no-store" });
      }
      if (name === "pushHeldComputer") {
        // A tar unpacked by the computer's tar.push (computers-push.ts), each protocol call through that same handler.
        // Past its limits.max_seconds it is refused as a call is, unchanged or not.
        const run = withinCap(await heldRunOf(call, id));
        const bytes = await bytesOf(req, MAX_PUSH_BYTES);
        const client = { call: (method: string, params: Json) => heldRoute("callRunComputer", run.run_id, { method, params }, store, { context: ctx }) };
        return send(res, 200, await pushAnswer(client, store.settings, run.run_id, bytes, url.searchParams), { "cache-control": "no-store" });
      }
      const body = name === "startHeldComputer" ? await bodyOf(req) : undefined;
      const key = req.headers["idempotency-key"];
      const processId = name === "getHeldComputerExec" && second ? decodeRouteParam(second, name) : undefined;
      const answer = await heldComputersRoute(name, call, deps.heldComputers, { id, query: url.searchParams, ...(processId === undefined ? {} : { processId }), ...(body ? { body, trustedLive: deps.heldLiveUsage?.(req) } : {}), ...(typeof key === "string" ? { key } : {}) });
      return send(res, answer.status, answer.body, { "cache-control": "no-store", ...answer.headers });
    },
  };
}
