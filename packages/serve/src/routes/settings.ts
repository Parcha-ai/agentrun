import type { IncomingMessage, ServerResponse } from "node:http";
import type { CalendarRouteDeps } from "../calendar/routes.js";
import { ApiError } from "../errors.js";
import { fullTag, type LocalModelDeps, localModelView, localPulls, type Machine, pullLocalModel, pullThrough, readMachine } from "../local-model.js";
import type { McpServersOverStore } from "../mcp-servers-store.js";
import { ollamaForget, ollamaModels } from "../ollama-provider.js";
import type { Json } from "../validate.js";

type SettingsHttp = {
  bodyOf(req: IncomingMessage): Promise<Json>;
  send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string>): void;
  stopping: Pick<AbortController, "signal">;
};

type LocalModels = SettingsHttp & {
  env(): NodeJS.ProcessEnv;
  notOwn: readonly string[];
  machine(): (() => Promise<Machine>) | undefined;
  pullStallMs: number | undefined;
  log: ((line: string) => void) | undefined;
  ollamaNow(): Promise<void>;
};

export function localModelRoutes({ env, notOwn, machine, pullStallMs, log, ollamaNow, stopping, bodyOf, send }: LocalModels) {
  /** How many times a pull's end reads the Ollama listing for its tag before it fails (ollamaPulled). */
  const PULL_LISTED_TRIES = 6;
  /** After a pull of `tag` here ends (local-model.ts): the kept listing dropped and read again at once until it lists
   *  `tag` (a listing whose ask of one model failed lists it not), and the reading made again where it differs, so the
   *  model is in the picker and is the default with no wait for OLLAMA_TTL_MS before the pull says done. Never listed
   *  after PULL_LISTED_TRIES reads, the pull fails in words, so the card never runs a template on another model. */
  const ollamaPulled = async (tag: string) => {
    for (let tries = 1; ; tries++) {
      ollamaForget(env());
      const listed = await ollamaModels(env());
      if (listed.some((model) => model.name === fullTag(tag))) break;
      if (tries >= PULL_LISTED_TRIES) throw new Error(`Ollama finished pulling ${tag} but does not list it yet. Press Pull again.`);
      await new Promise((resolve) => setTimeout(resolve, 250 * tries));
    }
    await ollamaNow();
  };
  /** This machine, read once (local-model.ts readMachine), or a test's. */
  let machineRead: Promise<Machine> | undefined;
  const machineOf = () => (machineRead ??= (machine() ?? readMachine)());
  const pulls = localPulls({ pull: pullThrough(env, pullStallMs), finished: ollamaPulled, ...(log ? { log } : {}), signal: stopping.signal });
  const localModelDeps = (): LocalModelDeps => ({ env: env(), notOwn, machine: machineOf, pulls });

  // A free local model (local-model.ts): never through `idempotent`, as a pull is one at a time and says so itself.
  async function getLocalModel(res: ServerResponse) {
    return send(res, 200, await localModelView(localModelDeps()), { "cache-control": "no-store" });
  }

  async function pull(req: IncomingMessage, res: ServerResponse) {
    return send(res, 202, await pullLocalModel(localModelDeps(), await bodyOf(req)), { "cache-control": "no-store" });
  }

  return { getLocalModel, pull };
}

type SavedSettings = SettingsHttp & {
  mcpServers: Pick<McpServersOverStore, "outboundReach">;
  heldEmailPassword(): Promise<void>;
  heldCalendar(): Promise<void>;
  email(name: string, body: Json | undefined): Promise<unknown>;
  calendar(name: string, body: Json | undefined, access: Pick<CalendarRouteDeps, "reach" | "network" | "signal">): Promise<unknown>;
  gateway(name: string, body: Json | undefined): Promise<unknown>;
};

export function savedSettingsRoutes({ bodyOf, send, stopping, mcpServers, heldEmailPassword, heldCalendar, email, calendar, gateway }: SavedSettings) {
  function accountAnswer(res: ServerResponse, answer: unknown) {
    if (answer === undefined) return void res.writeHead(204, { "cache-control": "no-store" }).end();
    return send(res, 200, answer, { "cache-control": "no-store" });
  }

  // Never through `idempotent`: its record keeps the body, and the body holds the password.
  async function emailAccount(name: string, req: IncomingMessage, res: ServerResponse) {
    const body = name === "saveEmailAccount" || name === "testEmailAccount" ? await bodyOf(req) : undefined;
    if (name === "saveEmailAccount" && stopping.signal.aborted) throw new ApiError("unavailable", "The server is shutting down: the account was not saved.");
    const answer = await email(name, body);
    if (name === "saveEmailAccount") await heldEmailPassword();
    return accountAnswer(res, answer);
  }

  // Never through `idempotent` either: its record keeps the body, and the body holds the calendar's address. A read
  // reaches loopback only on a local install (its fakes), and a private host only where the owner allows it.
  async function calendarAccount(name: string, req: IncomingMessage, res: ServerResponse) {
    const body = name === "saveCalendar" || name === "testCalendar" ? await bodyOf(req) : undefined;
    if (name === "saveCalendar" && stopping.signal.aborted) throw new ApiError("unavailable", "The server is shutting down: the calendar was not saved.");
    // The MCP servers' network and reach (mcp-oauth.ts calendarAt is mcpServerAt's rule), and their stop with the server's.
    const outbound = await mcpServers.outboundReach();
    const answer = await calendar(name, body, { reach: async () => outbound.reach, network: outbound.network, signal: AbortSignal.any([outbound.signal, stopping.signal]) });
    if (name === "saveCalendar") await heldCalendar();
    return accountAnswer(res, answer);
  }

  // The model gateway saved in the console (model-gateway.ts): never through `idempotent`, as its body may hold the
  // key; a save or removal makes the reading again (gatewayChanged), so capabilities and the next run see it at once.
  async function modelGateway(name: string, req: IncomingMessage, res: ServerResponse) {
    // The test's body is optional (none: the gateway in force is asked); a save's is not.
    const sent = Number(req.headers["content-length"] ?? 0) > 0 || req.headers["transfer-encoding"] !== undefined;
    const body = name === "saveModelGateway" || (name === "testModelGateway" && sent) ? await bodyOf(req) : undefined;
    if ((name === "saveModelGateway" || name === "deleteModelGateway") && stopping.signal.aborted) throw new ApiError("unavailable", "The server is shutting down: the model gateway was not changed.");
    const answer = await gateway(name, body);
    return send(res, 200, answer, { "cache-control": "no-store" });
  }

  return { emailAccount, calendarAccount, modelGateway };
}
