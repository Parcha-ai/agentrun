import type { IncomingMessage, ServerResponse } from "node:http";
import { decodeRouteParam } from "../http-request.js";
import { apiOnlyTriggerEdit, apiOnlyTriggerMade, apiOnlyTurnsOn } from "../api-only.js";
import { BODY_FIELDS } from "../body-fields.js";
import { API_ONLY_ENV } from "../env-switch.js";
import { ApiError, invalid } from "../errors.js";
import type { createIdempotency } from "../idempotency.js";
import { type PushDeps, receivePush } from "../push-handler.js";
import type { Agents } from "../store/index.js";
import type { Source } from "../trigger-adapter.js";
import { triggersInWorkspace } from "../trigger-scope.js";
import { scopedShown, triggerMade, triggerRotated } from "../trigger-secrets-shown.js";
import type { GivenSecret } from "../trigger-signatures.js";
import type { Triggers } from "../triggers.js";
import { type Json, unknownFields } from "../validate.js";
import { connectionEvent } from "../wake-connection.js";
import { handedEvent } from "../wake-pull-request.js";
import { workspaceNow } from "../workspace-scope.js";

type Answer = { status: number; body: unknown; headers?: Record<string, string> };

interface TriggerRouteDeps {
  readonly triggers: Pick<Triggers,
    "list" | "create" | "rotate" | "give" | "get" | "update" | "remove" | "fire" | "firings" | "firing" | "conversation" | "release" | "handedPull" | "handedConnection" |
    "pushedSource" | "ignored" | "listening" | "receive" | "scoped">;
  readonly agents: Pick<Agents, "list">;
  apiOnly(): boolean | undefined;
  hasLaunchHook(): boolean;
  readonly push: Required<Pick<PushDeps, "adapters" | "notice" | "setting" | "refused" | "say">> & {
    readonly bodyMs: number | undefined;
  };
  embeddedBackend(req: IncomingMessage): boolean;
  /** Whether the launch hook's host sent it: a server token, naming no person. */
  byHost(req: IncomingMessage): boolean;
  bodyOf(req: IncomingMessage): Promise<Json>;
  send(res: ServerResponse, status: number, body: unknown, headers?: Record<string, string>): void;
  keyedMake: ReturnType<typeof createIdempotency>["keyedMake"];
  mayHoldSecrets(req: IncomingMessage): boolean;
  withSecretOf<T extends { id: string; source: { kind: string } }>(view: T): T;
  givenFor(source: Source): GivenSecret | undefined;
  /** Masks trigger `id`'s cached create answers whole once it is deleted: the map, its file and the store's (idempotency.ts
   *  cachedMaskedGone). */
  cachedMaskedGone(id: string): Promise<unknown>;
  idempotencySaid(fields: Record<string, string>): void;
  cutRelease(text: string): string;
}

export function triggerRoutes({
  triggers, agents, apiOnly, hasLaunchHook, embeddedBackend, byHost, bodyOf, send, keyedMake, mayHoldSecrets,
  withSecretOf, givenFor, cachedMaskedGone, idempotencySaid, cutRelease, push,
}: TriggerRouteDeps) {
  return {
    async receiveHook(req: IncomingMessage, res: ServerResponse, pattern: RegExp, path: string) {
      // An API-only server takes a trigger's own hook alone (no source's whose key is the server's, as GitHub's is), for a
      // trigger it would turn on, so the firing goes to the backend (api-only.ts).
      const hookAdapters = apiOnly() ? push.adapters.filter((adapter) => adapter.settings?.scope === "trigger") : push.adapters;
      const takes = apiOnly() ? (source: string, target: string) => apiOnlyTurnsOn(source, target, hasLaunchHook()) : undefined;
      // A body cut at its cap or its time is answered, then its socket closed: never read to its end.
      const deps: PushDeps = {
        adapters: hookAdapters,
        hooked: (id) => triggers.pushedSource(id, takes),
        ...(push.bodyMs !== undefined ? { bodyMs: push.bodyMs } : {}),
        ignored: (id, eventId) => triggers.ignored(id, eventId),
        listening: (kind) => triggers.listening(kind),
        notice: push.notice,
        receive: (id, eventId, payload, attrs, conversation) => triggers.receive(id, eventId, payload, attrs, conversation),
        scoped: (kind, scope) => triggers.scoped(kind, scope),
        setting: push.setting,
        refused: push.refused,
        say: push.say,
      };
      const [, segment, sub] = pattern.exec(path)!;
      const answer = await receivePush(deps, req, segment!, sub);
      return send(res, answer.status, answer.body, answer.headers ?? {});
    },

    async listTriggers(res: ServerResponse) {
      // A scoped request lists the triggers of its own workspace's agents alone (trigger-scope.ts).
      const workspace = workspaceNow();
      const listed = workspace === undefined ? (await triggers.list()).triggers : await triggersInWorkspace(workspace, { agents }, async (keep) => (await triggers.list(keep)).triggers);
      return send(res, 200, { triggers: listed.map(withSecretOf) });
    },

    async createTrigger(req: IncomingMessage, res: ServerResponse) {
      const body = await bodyOf(req);
      // On an API-only server, made only where its apply would make it (api-only.ts); routing serves this to a scoped request alone.
      if (apiOnly()) {
        const refused = apiOnlyTriggerMade(body, hasLaunchHook(), embeddedBackend(req));
        if (refused.length) throw invalid(refused);
      }
      // A webhook trigger's secret is in its first answer alone: the Idempotency-Key's record keeps the trigger and a
      // note, so a retry under the key gets the same trigger, never a second one, and never the secret.
      let secret: string | undefined;
      const answerOf = (made: Awaited<ReturnType<Triggers["get"]>>, shown?: string): Answer => {
        // A trigger whose sender makes its secret (Stream's) starts with none: it answers its metadata, as a read does,
        // and says how to give it.
        const given = shown ? undefined : givenFor(made.source);
        const view = withSecretOf(made);
        const unset = given ? { ...view, note: `${given.sender} makes this trigger's secret: give it on the trigger's page in the console (Set secret), or with PUT /v2/triggers/${made.id}/secret ({"secret": "${given.prefix}..."}) from the owner's signed-in session: the API token can't write a secret. Until then every request to its hook_url is refused.` } : view;
        const once = shown !== undefined || (!given && "secret" in view);
        return { status: 201, body: once ? { ...made, note: `Its secret was shown once, in the first answer; POST /v2/triggers/${made.id}/secret makes a new one.` } : unset, headers: { location: `/v2/triggers/${made.id}` } };
      };
      const answer = await keyedMake(req, "/triggers", body, async (receipt) => {
        const { secret: shown, ...made } = await triggers.create(body, receipt ? { receipt } : {});
        secret = shown;
        return answerOf(made, shown);
      }, async (id) => answerOf(await triggers.get(id)));
      const replayed = answer.headers?.["idempotent-replayed"] === "true";
      const { note: _, ...first } = answer.body as Json;
      // Its minted secret to the owner's session, or to a request in a workspace (trigger-secrets-shown.ts); the token
      // gets secret_set and the words.
      return send(res, answer.status, secret && !replayed ? triggerMade(first, secret, mayHoldSecrets(req) || scopedShown(), new Date().toISOString()) : answer.body, answer.headers);
    },

    async rotateTriggerSecret(req: IncomingMessage, res: ServerResponse, id: string) {
      // A secret write: the dispatch's one check let only the owner's session, or a request in a workspace for a trigger
      // of its own, this far (trigger-secrets-shown.ts).
      // It takes no body: the new secret is made here, never given. Any body is refused before it rotates, `{}` too: a
      // length other than 0, or one sent chunked, is a body whatever it holds.
      if (req.headers["transfer-encoding"] !== undefined || Number(req.headers["content-length"] ?? 0) !== 0) {
        throw invalid([{ field: "body", reason: "not_allowed", message: "Rotating a trigger's secret takes no body: send none, and the new secret is made here." }]);
      }
      // A trigger whose sender makes its secret (Stream's) has none made here: rotate refuses it, naming PUT.
      return send(res, 200, triggerRotated(id, (await triggers.rotate(id)).secret, new Date().toISOString()));
    },

    async setTriggerSecret(req: IncomingMessage, res: ServerResponse, id: string) {
      // A secret write, as a rotation is (trigger-secrets-shown.ts): the owner's session alone. A trigger whose sender
      // makes its secret (Stream's) takes that secret as the body's `secret`, alone; it is sealed and never answered.
      // One whose secret is made here takes none (triggers.ts give): POST makes a new one. Every refusal comes before
      // anything is written, so an empty or wrong body never touches the secret the trigger has.
      const body = await bodyOf(req);
      const extra = unknownFields(body, BODY_FIELDS.setTriggerSecret);
      if (extra.length) throw invalid(extra);
      await triggers.give(id, body.secret);
      return send(res, 200, triggerRotated(id, undefined, new Date().toISOString()));
    },

    async getTrigger(res: ServerResponse, id: string) {
      return send(res, 200, withSecretOf(await triggers.get(id)));
    },

    async updateTrigger(req: IncomingMessage, res: ServerResponse, id: string) {
      const body = await bodyOf(req);
      // On an API-only server, held to what it makes (api-only.ts apiOnlyTriggerEdit): in a workspace any field, a new
      // source or target checked as a make's (its agent or run in the workspace: triggerDeps); with the server's own
      // token `enabled` alone. On only where its firings go to the launch hook.
      if (apiOnly()) {
        const trigger = await triggers.get(id);
        const refused = apiOnlyTriggerEdit(body, trigger.source.kind, hasLaunchHook(), trigger.target.kind, workspaceNow() !== undefined, embeddedBackend(req));
        if (refused.length) throw invalid(refused);
      }
      // Its secret's metadata as a read answers it, so a page showing the changed trigger keeps saying it is set.
      return send(res, 200, withSecretOf(await triggers.update(id, body)));
    },

    async deleteTrigger(res: ServerResponse, id: string) {
      // Deleted here whatever its sender says; what could not be removed there is answered (Composio's instance).
      const said = await triggers.remove(id);
      // Its cached create answers are masked now and saved, so no later start has to find the trigger to mask them. A
      // failed save is said by a code; the map is masked already, so a replay from it is too, and a store answer a failed
      // rewrite left is masked at the next start.
      await cachedMaskedGone(id).catch((error: NodeJS.ErrnoException) => idempotencySaid({ condition: "idempotency_not_saved", trigger: id, error: typeof error?.code === "string" ? error.code : "error", level: "error" }));
      if (said) return send(res, 200, { deleted: true, ...(said as Record<string, unknown>) });
      return void res.writeHead(204, { "cache-control": "no-store" }).end();
    },

    async fireTrigger(req: IncomingMessage, res: ServerResponse, id: string) {
      const key = req.headers["idempotency-key"];
      if (typeof key !== "string" || key.length < 1 || key.length > 255) throw new ApiError("bad_request", "Running a trigger now takes an Idempotency-Key of 1 to 255 characters: a retry with the same key fires it once.");
      // On an API-only server, fired only where it may be on (api-only.ts apiOnlyTurnsOn), so the firing goes to the launch hook.
      if (apiOnly()) {
        const trigger = await triggers.get(id);
        if (!apiOnlyTurnsOn(trigger.source.kind, trigger.target.kind, hasLaunchHook())) {
          throw invalid([{ field: "id", reason: "not_an_option", message: `This server serves the run API only (${API_ONLY_ENV}=1), where a trigger is run now only if it may be on here: a schedule or a feed that starts runs, with the launch hook set, so its firing goes to your backend.` }]);
        }
      }
      const fired = await triggers.fire(id, key);
      return send(res, fired.created ? 202 : 200, fired.firing, fired.created ? {} : { "idempotent-replayed": "true" });
    },

    async listTriggerFirings(res: ServerResponse, id: string) {
      return send(res, 200, await triggers.firings(id));
    },

    async getTriggerFiring(res: ServerResponse, id: string, second: string | undefined) {
      return send(res, 200, await triggers.firing(id, decodeRouteParam(second!, "getTriggerFiring")));
    },

    async getTriggerConversation(res: ServerResponse, id: string, second: string | undefined) {
      return send(res, 200, await triggers.conversation(id, decodeRouteParam(second!, "getTriggerConversation")));
    },

    async handPullRequestEvent(req: IncomingMessage, res: ServerResponse, run: () => Promise<{ readonly id: string; readonly agentId: string }>) {
      if (!hasLaunchHook()) throw new ApiError("not_found", "This server has no launch hook: its own GitHub App brings it what happens to a pull request.");
      if (!byHost(req)) throw new ApiError("forbidden", "What happened to a pull request is taken only from the launch hook's host: a request a server token (AGENTRUN_TOKENS) opened, naming no person (no AgentRun-Caller).");
      const { id, agentId } = await run();
      const event = handedEvent(await bodyOf(req));
      if ("issues" in event) throw invalid(event.issues);
      return send(res, 200, { taken: await triggers.handedPull(agentId, id, event) });
    },

    async handWakeEvent(req: IncomingMessage, res: ServerResponse, run: () => Promise<{ readonly id: string; readonly agentId: string }>) {
      if (!hasLaunchHook()) throw new ApiError("not_found", "This server has no launch hook, so no run here waits on a connection.");
      if (!byHost(req)) throw new ApiError("forbidden", "What happened at a connection is taken only from the launch hook's host: a request a server token (AGENTRUN_TOKENS) opened, naming no person (no AgentRun-Caller).");
      const { id, agentId } = await run();
      const event = connectionEvent(await bodyOf(req));
      if ("issues" in event) throw invalid(event.issues);
      return send(res, 200, { taken: await triggers.handedConnection(agentId, id, event) });
    },

    async releaseTriggerFiring(req: IncomingMessage, res: ServerResponse, id: string, second: string | undefined) {
      // The launch hook's host took the firing and will start no run for it: failed now, or skipped when its job was
      // cancelled, its trigger's room free. Its words are kept, and a failure's sent on (trigger.failed), as any stored
      // string is, cut of every secret the server holds.
      return send(res, 200, await triggers.release(id, decodeRouteParam(second!, "releaseTriggerFiring"), await bodyOf(req), (text) => cutRelease(text)));
    },
  };
}
