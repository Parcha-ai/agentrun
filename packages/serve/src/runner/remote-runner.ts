// The runner process in remote mode (remote-mode.ts): startRunnerProcess's branch for a runner whose environment names the
// server's runner API. It opens no store and boots no seal key: its hello tells it the store's kind, schema and runner
// floor, the lease its claims hold and the caps; its presence row, its claims, their renewals and releases all go through
// the API (runner-port.ts RemoteRunnerPort), each run's call with that run's claim token.
import { randomUUID } from "node:crypto";
import { migrationsIn } from "../store/postgres/migrate.js";
import { SCHEMA_VERSION } from "../store/schema.js";
import type { LoopFactory } from "./loop-contract.js";
import { keepPresence, type Presence } from "./presence.js";
import type { RemoteMode } from "./remote-mode.js";
import { RemoteRunnerPort, type RunnerHello } from "./runner-port.js";
import { RUNNER_LOOPS, RUNNER_RENEW_EVERY_MS, RUNNER_STOP_MARGIN_MS, type Runner, type RunnerEvent, startRunner } from "./runner.js";

/** How long a claims:wait asks the server to hold its request while there is nothing to claim (ms). The runner's close
 *  stops a wait at once (RemoteRunnerPort.stopWaiting), so this never holds a close up. */
export const REMOTE_WAIT_MS = 10_000;

/** The store's schema version this build knows, of the store's kind (the newest migration on Postgres, SQLite's version). */
export const knownSchemaOf = (kind: string): number => (kind === "postgres" ? migrationsIn().at(-1)!.version : SCHEMA_VERSION);

/** Why a runner of this build can't run beside the store `hello` describes, or undefined while it can: a runner floor above
 *  the version this build knows (a later server's migration that breaks earlier runners). */
export function floorRefusal(hello: Pick<RunnerHello, "store">): string | undefined {
  const known = knownSchemaOf(hello.store.kind);
  if (hello.store.runnerFloor === null || hello.store.runnerFloor <= known) return undefined;
  return `the store is at schema version ${hello.store.version}, and its runner floor rose to ${hello.store.runnerFloor}, above the version this runner knows (${known}): a later server changed the schema in a way this runner cannot run beside`;
}

export interface RemoteRunnerOptions {
  readonly remote: RemoteMode;
  readonly name: string;
  /** Each claim's loop, made over the runner's port to the server (`loopOf`), or given as is (`createLoop`). */
  readonly loopOf?: (port: RemoteRunnerPort) => LoopFactory;
  readonly createLoop?: LoopFactory;
  readonly loops?: number;
  readonly drainMs?: number;
  readonly onEvent?: (event: RunnerEvent) => void;
  readonly onBeat?: () => void;
  readonly warn: (message: string) => void;
  /** How often the server's hello is asked again for its runner floor (ms). Default RUNNER_RENEW_EVERY_MS. */
  readonly floorEveryMs?: number;
  /** For tests: the retry budget of each call (RemoteRunnerPort's retryMs). */
  readonly retryMs?: number;
  /** For tests: how long a claims:wait waits on the server. Default REMOTE_WAIT_MS. */
  readonly waitMs?: number;
}

/** A remote runner, claiming. */
export interface RemoteRunnerProcess {
  readonly runner: Runner;
  readonly port: RemoteRunnerPort;
  readonly hello: RunnerHello;
  readonly store: { readonly kind: string; readonly schema: number };
  readonly outdated: Promise<string>;
  close(): Promise<void>;
}

/** A refusal of the remote runner's start, in words: the server refused its hello, or its floor is above this build. */
export class RemoteRunnerRefused extends Error {
  override readonly name = "RemoteRunnerRefused";
}

/** Says hello to the server's runner API, keeps this runner's presence through it, and starts claiming over it. */
export async function startRemoteRunner(options: RemoteRunnerOptions): Promise<RemoteRunnerProcess> {
  const port = new RemoteRunnerPort({ url: options.remote.url, key: options.remote.key, pin: options.remote.pin, runner: options.name, waitMs: options.waitMs ?? REMOTE_WAIT_MS, ...(options.retryMs !== undefined ? { retryMs: options.retryMs } : {}) });
  let hello: RunnerHello;
  try {
    hello = await port.hello();
  } catch (error) {
    await port.close();
    throw new RemoteRunnerRefused(`the server's runner API at ${options.remote.url.origin} refused this runner's hello: ${(error as Error).message}`, { cause: error });
  }
  const below = floorRefusal(hello);
  if (below) {
    await port.close();
    throw new RemoteRunnerRefused(below);
  }
  const known = knownSchemaOf(hello.store.kind);
  port.knowsSchema(known);
  const slots = options.loops ?? RUNNER_LOOPS;
  let presence: Presence | undefined;
  let runner: Runner;
  try {
    presence = keepPresence(port.runners, options.name, null, { warn: options.warn, incarnation: randomUUID(), slots });
    runner = startRunner({
      store: port,
      createLoop: options.loopOf ? options.loopOf(port) : options.createLoop!,
      name: options.name,
      presence,
      // Each end's census made by the server (runner-api/archil.ts censusOf), which holds the seal key and the Archil key
      // the run's files are read with; a run this runner no longer holds has none, and its end writes "unscanned".
      census: async (runId: string) => {
        const claim = port.claimOf(runId);
        return claim ? ((await port.callClaim(claim, "/census", {}, "census", false)) as Awaited<ReturnType<NonNullable<Parameters<typeof startRunner>[0]["census"]>>>) : undefined;
      },
      // The server's lease, renewed a third of the way in and given up a sixth before its end when it is shorter than the
      // store's own (a test's): the defaults otherwise.
      leaseMs: hello.leaseMs,
      renewEveryMs: Math.min(RUNNER_RENEW_EVERY_MS, Math.floor(hello.leaseMs / 3)),
      stopMarginMs: Math.min(RUNNER_STOP_MARGIN_MS, Math.floor(hello.leaseMs / 6)),
      loops: slots,
      ...(options.drainMs ? { drainMs: options.drainMs } : {}),
      ...(options.onEvent ? { onEvent: options.onEvent } : {}),
      ...(options.onBeat ? { onBeat: options.onBeat } : {}),
    });
  } catch (error) {
    await presence?.close();
    await port.close();
    throw error;
  }
  // The runner floor, asked of the server again at each renewal: a floor above this build stops its claims, as a store's
  // floor read does a runner on the store (main.ts watchFloor).
  let settle!: (why: string) => void;
  const outdated = new Promise<string>((resolve) => (settle = resolve));
  const floorTimer = setInterval(() => {
    port.hello().then((again) => {
      const why = floorRefusal(again);
      if (why) {
        clearInterval(floorTimer);
        settle(why);
      }
    }, () => undefined);
  }, options.floorEveryMs ?? RUNNER_RENEW_EVERY_MS);
  floorTimer.unref();
  let closing: Promise<void> | undefined;
  const kept = presence;
  const close = () =>
    (closing ??= (async () => {
      clearInterval(floorTimer);
      // Its waits stopped first: a claims:wait held open on the server ends now, so the runner's close waits for no poll.
      port.stopWaiting();
      try {
        await runner.close();
        await kept.close();
      } finally {
        await port.close();
      }
    })());
  void outdated.then(() => close()).catch(() => undefined);
  return { runner, port, hello, store: { kind: hello.store.kind, schema: known }, outdated, close };
}
