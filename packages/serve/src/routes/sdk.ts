import { createHash } from "node:crypto";
import { send } from "../http-reply.js";
import { decodeRouteParam } from "../http-request.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AgentEntry } from "../agents-store.js";
import type { CliConnection, CliLearningConnections } from "../cli-learning/connections.js";
import { ApiError } from "../errors.js";
import type { createIdempotency } from "../idempotency.js";
import { type LearningMode, learnsOf } from "../learning.js";
import type { learningModelOf } from "../learning-model.js";
import { NATIVE_RUNTIME_FACTS } from "../native/runtimes.js";
import type { Observations } from "../observation/observer.js";
import type { RunLaunch } from "../run-launch.js";
import type { servedRunLearning } from "../run-learning-served.js";
import type { StartDeps } from "../runs-over-store.js";
import { type SdkRuns, sdkOf } from "../sdk/runs.js";
import { loopbackAddress } from "../serves-others.js";
import type { AgenticBody } from "../store/index.js";
import { type Json, stable } from "../validate.js";

type Match = { name: string; pattern: RegExp };
type Runs = Pick<SdkRuns, "authenticate" | "start" | "receipt" | "events" | "complete" | "status">;
type Connections = Pick<CliLearningConnections, "authenticate" | "get" | "recordWindow" | "enroll" | "list" | "revoke">;
type ModelArgs = Parameters<typeof learningModelOf>;
type Start = Parameters<SdkRuns["start"]>;

interface SdkDeps<Broker extends Connections> {
  bodyOf(req: IncomingMessage): Promise<Json>;
  needAgent(id: string): Promise<AgentEntry>;
  servesOthers(): boolean;
  linkOrigin(req: IncomingMessage): string;
  learning: LearningMode;
  learningModel(): (revision: ModelArgs[1], options?: ModelArgs[2]) => ReturnType<typeof learningModelOf>;
  pinnedOf: StartDeps["pinnedOf"];
  idempotent: ReturnType<typeof createIdempotency>["idempotent"];
  connections(): Broker;
  cliAuth(): Pick<SdkRuns, "authenticate">;
  cliRuns(connection: CliConnection, broker?: Broker): Runs;
  sdkRuns(): Runs;
  start(sdk: Runs, entry: AgentEntry, body: Json, origin: Start[3], compile: Start[4], url: string, cli?: Start[6]): ReturnType<SdkRuns["start"]>;
  readLaunch(runId: string): Promise<{ body: unknown }>;
  readRunLearning(runId: string): ReturnType<typeof servedRunLearning>;
  observations(): Pick<Observations, "snapshot">;
  mayCapture(): Promise<void>;
  grantLocal(id: string, consent: unknown): Promise<unknown>;
  grantSync(id: string): Promise<unknown>;
  sweepLocalSources(): Promise<void>;
}

export function sdkRoutes<Broker extends Connections>({
  bodyOf, needAgent, servesOthers, linkOrigin, learning, learningModel, pinnedOf, idempotent,
  connections, cliAuth, cliRuns, sdkRuns, start, readLaunch, readRunLearning, observations,
  mayCapture, grantLocal, grantSync, sweepLocalSources,
}: SdkDeps<Broker>) {
  async function startCliLearningRun(req: IncomingMessage, res: ServerResponse, found: Match, path: string) {
    if (servesOthers() || !loopbackAddress(req.socket.remoteAddress ?? "")) throw new ApiError("forbidden", "CLI learning runs require the enrolled local source server.");
    const connectionId = decodeRouteParam(found.pattern.exec(path)![1]!, found.name);
    const broker = connections();
    const connection = await broker.authenticate(connectionId, String(req.headers.authorization ?? "").replace(/^Bearer /, ""));
    if (!req.headers["idempotency-key"]) throw new ApiError("bad_request", "A CLI prompt window requires Idempotency-Key.");
    const body = await bodyOf(req);
    if (
      Object.keys(body).some(key => !["session_id", "turn_id", "input", "instructions", "policy_complete", "model"].includes(key)) ||
      typeof body.session_id !== "string" || !body.session_id || body.session_id.length > 256 ||
      typeof body.turn_id !== "string" || !body.turn_id || body.turn_id.length > 256 ||
      typeof body.policy_complete !== "boolean"
    ) throw new ApiError("input_invalid", "Supply session_id, turn_id, input, instructions, and explicit policy_complete.");
    const entry = await needAgent(connection.agent_id);
    const runtime = NATIVE_RUNTIME_FACTS[connection.runtime].captureRuntime;
    const sdk = cliRuns(connection, broker);
    const input = { runtime, input: body.input, instructions: body.instructions, ...(body.model !== undefined ? { model: body.model } : {}) };
    const key = `cli-window:${connectionId}:${connection.generation}:${createHash("sha256").update(`${body.session_id}\0${body.turn_id}`).digest("hex")}`;
    const fingerprint = createHash("sha256").update(stable(body)).digest("hex");
    const answer = await idempotent(req, `${path}:${connection.generation}`, body, async () => ({
      status: 201,
      body: await start(sdk, entry, input, { key, fingerprint }, { check: async () => {} }, linkOrigin(req), {
        runtime, connection_id: connectionId, connection_generation: connection.generation,
        session_id: body.session_id as string, turn_id: body.turn_id as string,
        instructions: String(body.instructions ?? ""), policy_complete: body.policy_complete as boolean
      })
    }));
    const receipt = await sdk.receipt((answer.body as { run_id: string }).run_id, linkOrigin(req));
    await broker.recordWindow(connectionId, connection.generation, receipt.run_id, body.session_id as string);
    return send(res, answer.status, receipt, answer.headers);
  }

  async function cliLearningRun(req: IncomingMessage, res: ServerResponse, found: Match, path: string) {
    const runId = decodeRouteParam(found.pattern.exec(path)![1]!, found.name);
    const authentication = cliAuth();
    await authentication.authenticate(runId, String(req.headers.authorization ?? "").replace(/^Bearer /, ""));
    const launch = (await readLaunch(runId)).body as unknown as RunLaunch;
    if (!launch.cli_learning) throw new ApiError("not_found", "This is not a CLI learning prompt window.");
    const connection = await connections().get(launch.cli_learning.connection_id);
    if (!connection.active || connection.generation !== launch.cli_learning.connection_generation) throw new ApiError("unauthenticated", "The CLI learning connection was disconnected.");
    const sdk = cliRuns(connection);
    if (found.name === "cliLearningEvents") return send(res, 200, await sdk.events(runId, await bodyOf(req)));
    if (found.name === "completeCliLearningRun") {
      const result = await sdk.complete(runId, await bodyOf(req));
      await connections().recordWindow(connection.connection_id, connection.generation, runId, launch.cli_learning.session_id);
      return send(res, 200, result);
    }
    return send(res, 200, { ...await sdk.status(runId), learning: await readRunLearning(runId) });
  }

  async function sdkRun(req: IncomingMessage, res: ServerResponse, found: Match, path: string) {
    const runId = decodeRouteParam(found.pattern.exec(path)![1]!, found.name);
    const sdk = sdkRuns();
    await sdk.authenticate(runId, String(req.headers.authorization ?? "").replace(/^Bearer /, ""));
    if (found.name === "sdkRunEvents") return send(res, 200, await sdk.events(runId, await bodyOf(req)));
    if (found.name === "completeSdkRun") return send(res, 200, await sdk.complete(runId, await bodyOf(req)));
    return send(res, 200, { ...await sdk.status(runId), learning: await readRunLearning(runId) });
  }

  async function enrollCliLearning(req: IncomingMessage, res: ServerResponse) {
    if (!loopbackAddress(req.socket.remoteAddress ?? "")) throw new ApiError("forbidden", "CLI learning enrollment must come from the local source machine.");
    const { source_sync, ...body } = await bodyOf(req);
    // Asked for source sync, the server's refusal of it comes before anything is saved (LocalSources.mayCapture).
    if (source_sync !== undefined) await mayCapture();
    const connection = await connections().enroll(body);
    if (source_sync !== undefined) {
      await grantLocal(connection.agent_id, source_sync);
      await grantSync(connection.agent_id);
      void sweepLocalSources();
    }
    return send(res, 201, connection);
  }

  async function listCliLearning(res: ServerResponse) {
    return send(res, 200, await connections().list());
  }

  async function revokeCliLearning(res: ServerResponse, id: string) {
    return send(res, 200, await connections().revoke(id));
  }

  async function startSdkRun(req: IncomingMessage, res: ServerResponse, id: string, path: string) {
    if (!req.headers["idempotency-key"]) throw new ApiError("bad_request", "An SDK run requires Idempotency-Key so a retried start never duplicates execution.");
    const body = await bodyOf(req), entry = await needAgent(id);
    // A learning SDK run's compile turn is asked on its agent's own model: checked reachable before the run starts.
    let compileModel: string | undefined;
    if (sdkOf(entry.revision?.body) && learnsOf((entry.revision!.body as AgenticBody).learning) && learning !== "off") {
      const configured = await learningModel()((await pinnedOf(entry, {}))!.revision);
      compileModel = configured.model ?? undefined;
    }
    const sdk = sdkRuns();
    const compile = { ...(compileModel ? { model: compileModel } : {}), check: async () => {
      // SdkRuns checks this only after its durable origin lookup, so a successful admission remains recoverable
      // when the owner has since changed its model or removed its key.
      const configured = await learningModel()(entry.revision, { checkCredential: true });
      if (!configured.ready) throw new ApiError("agent_not_runnable", configured.reason ?? "Configure a server learning model in Settings → API Keys.");
    } };
    const answer = await idempotent(req, path, body, async origin => ({
      status: 201, body: await start(sdk, entry, body, origin, compile, linkOrigin(req))
    }));
    // Re-read the pinned receipt even on an in-memory replay: credentials saved since
    // the first response must still be withheld without reselecting a different seed.
    const receipt = await sdk.receipt((answer.body as { run_id: string }).run_id, linkOrigin(req));
    return send(res, answer.status, receipt, answer.headers);
  }

  async function getObservations(res: ServerResponse, url: URL) {
    const days = Number(url.searchParams.get("days") ?? 30);
    if (!Number.isInteger(days) || days < 1 || days > 31) throw new ApiError("input_invalid", "Choose an observation window from 1 to 31 days.");
    return send(res, 200, await observations().snapshot(days, url.searchParams.get("session_id") ?? undefined));
  }

  return { startCliLearningRun, cliLearningRun, sdkRun, enrollCliLearning, listCliLearning, revokeCliLearning, startSdkRun, getObservations };
}
