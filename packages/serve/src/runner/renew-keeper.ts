// A runner's claim renews that a held event loop does not stop. The runner renews the claims it holds every
// RUNNER_RENEW_EVERY_MS on its own event loop (runner.ts renewAll). A synchronous step that holds that loop longer than a
// lease (a cut of a long text, a garbage collection over a large heap) holds the renews with it: every claim the runner
// holds runs out, another runner claims each one within a poll, and the held runner loses every run it had at once.
//
// The keeper is a worker thread with its own connection to the runner's Postgres store. The runner tells it, from its
// loop, which claims it holds (hold), and each telling is the loop's heartbeat, written to memory the two threads share.
// While that heartbeat is fresh the keeper does nothing: the loop renews its own claims. Once it is older than one renew
// interval and a little more (KEEPER_SLACK_MS), the loop is held and its renew did not go out, so the keeper renews the
// claims it was last told of, once per renew interval, under the store's ordinary fence (renewMany without `revive`): it
// only extends a lease that has not run out, at the claim's own epoch and runner. It never revives a lease, never claims
// a run, and never writes anything else. A run another write moved on (its end, a release, a hand-back: each moves the
// epoch) is fenced and keeps no lease from it.
//
// When the loop comes back, its claim's loss deadline has fired late, and its renew of the lapsed claim (runner.ts revive)
// lands, since no runner took the run meanwhile. A deadline that fires within its late margin while the keeper renewed
// recently goes the same way (renewedWithin), rather than losing a claim the keeper kept.
//
// Bounded: a loop held longer than KEEPER_MAX_HOLD_MS is no longer covered. A runner whose loop never comes back lets its
// runs go one lease after that, as before. A keeper that cannot start, or stops, leaves the runner as it was without one.
import { Worker } from "node:worker_threads";
import type { Claim } from "../store/index.js";
import { serveFile } from "../serve-file.js";
import { RUNNER_LEASE_MS, RUNNER_RENEW_EVERY_MS } from "./runner.js";

/** How much later than one renew interval the loop's heartbeat may be before the keeper renews in its place. */
export const KEEPER_SLACK_MS = 2_000;
/** The longest hold of the runner's loop the keeper covers: past it the keeper stops renewing, and the claims run out. */
export const KEEPER_MAX_HOLD_MS = 90_000;
/** How often the keeper reads the loop's heartbeat. */
export const KEEPER_TICK_MS = 500;
/** AGENTRUN_RENEW_KEEPER=off: no keeper (the runner's own renews only). */
export const RENEW_KEEPER_ENV = "AGENTRUN_RENEW_KEEPER";

/** The runner's side of a keeper (runner.ts RunnerOptions.keeper). */
export interface RenewKeeper {
  /** The claims the runner holds now, told from its loop: also the loop's heartbeat. */
  hold(claims: readonly Claim[]): void;
  /** Whether the keeper renewed any claim within the last `ms`. */
  renewedWithin(ms: number): boolean;
  /** Stops the keeper's thread and closes its connection. */
  close(): Promise<void>;
}

/** What the keeper's thread is started with. */
export interface KeeperData {
  readonly url: string;
  readonly schema: string;
  readonly leaseMs: number;
  readonly renewEveryMs: number;
  readonly slackMs: number;
  readonly maxHoldMs: number;
  readonly tickMs: number;
  /** Two wall-clock times in ms (BigInt64): [0] the loop's heartbeat, [1] the keeper's last renew that renewed a claim. */
  readonly shared: SharedArrayBuffer;
}

/** A message from the keeper's thread. */
export type KeeperLine =
  | { readonly kind: "ready" }
  | { readonly kind: "kept"; readonly claims: number; readonly renewed: number; readonly fenced: number; readonly busy: number; readonly heldMs: number }
  | { readonly kind: "error"; readonly message: string };

export interface KeeperOptions {
  readonly url: string;
  readonly schema: string;
  readonly leaseMs?: number;
  readonly renewEveryMs?: number;
  readonly slackMs?: number;
  readonly maxHoldMs?: number;
  readonly tickMs?: number;
  /** Told each line the keeper sends: its start, each renew it made in the loop's place, each failure. */
  readonly onLine?: (line: KeeperLine) => void;
  /** The keeper's script: the built worker by default. */
  readonly workerFile?: string;
}

/** A keeper's thread on the Postgres store at `url`, schema `schema`. */
export function startRenewKeeper(options: KeeperOptions): RenewKeeper {
  const shared = new SharedArrayBuffer(16);
  const times = new BigInt64Array(shared);
  const stamp = () => Atomics.store(times, 0, BigInt(Date.now()));
  stamp();
  const data: KeeperData = {
    url: options.url,
    schema: options.schema,
    leaseMs: options.leaseMs ?? RUNNER_LEASE_MS,
    renewEveryMs: options.renewEveryMs ?? RUNNER_RENEW_EVERY_MS,
    slackMs: options.slackMs ?? KEEPER_SLACK_MS,
    maxHoldMs: options.maxHoldMs ?? KEEPER_MAX_HOLD_MS,
    tickMs: options.tickMs ?? KEEPER_TICK_MS,
    shared,
  };
  const tell = options.onLine ?? (() => {});
  let worker: Worker | undefined = new Worker(options.workerFile ?? serveFile("dist/runner/renew-keeper-worker.js"), { workerData: data });
  worker.on("message", (line: KeeperLine) => tell(line));
  worker.on("error", (error) => tell({ kind: "error", message: `the renew keeper stopped: ${error instanceof Error ? error.message : String(error)}` }));
  worker.on("exit", () => (worker = undefined));
  // Never what keeps the process up: after its listeners, since a message listener holds the worker again.
  worker.unref();
  return {
    hold(claims) {
      stamp();
      worker?.postMessage(claims.map(({ runId, epoch, runner }) => ({ runId, epoch, runner })));
    },
    renewedWithin(ms) {
      const at = Number(Atomics.load(times, 1));
      return at > 0 && Date.now() - at <= ms;
    },
    async close() {
      const closing = worker;
      worker = undefined;
      if (!closing) return;
      // Held again while it closes: a process whose close awaits it has nothing else left to keep its loop turning.
      closing.ref();
      await new Promise<void>((resolve) => {
        const bound = setTimeout(() => void closing.terminate().finally(resolve), 2_000);
        closing.once("exit", () => (clearTimeout(bound), resolve()));
        closing.postMessage("close");
      });
    },
  };
}
