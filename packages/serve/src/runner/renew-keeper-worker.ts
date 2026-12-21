// The renew keeper's thread (renew-keeper.ts): its own connection to the runner's Postgres store, renewing the claims the
// runner last told it of while the runner's event loop is held, under the store's ordinary fence. It writes nothing else.
import { parentPort, workerData } from "node:worker_threads";
import { openPostgresStore, type Claim, type Store } from "../store/index.js";
import type { KeeperData, KeeperLine } from "./renew-keeper.js";

const data = workerData as KeeperData;
const port = parentPort!;
const times = new BigInt64Array(data.shared);
const say = (line: KeeperLine) => port.postMessage(line);
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

let claims: readonly Claim[] = [];
let closed = false;
let store: Store | undefined;
let renewing = false;
let lastTry = 0;

port.on("message", (said: unknown) => {
  if (said === "close") return void stop();
  if (Array.isArray(said)) claims = said as Claim[];
});

const timer = setInterval(() => void tick(), data.tickMs);

async function tick(): Promise<void> {
  if (closed || renewing || !store || claims.length === 0) return;
  const now = Date.now();
  const heldMs = now - Number(Atomics.load(times, 0));
  // The loop is alive (it renews its own claims), or held past what the keeper covers.
  if (heldMs < data.renewEveryMs + data.slackMs || heldMs > data.maxHoldMs) return;
  if (now - lastTry < data.renewEveryMs) return;
  renewing = true;
  lastTry = now;
  const asked = claims;
  try {
    const results = await store.renewMany(asked, { leaseMs: data.leaseMs });
    const renewed = results.filter((result) => result.kind === "renewed").length;
    if (renewed > 0) Atomics.store(times, 1, BigInt(now));
    say({ kind: "kept", claims: asked.length, renewed, fenced: results.filter((result) => result.kind !== "renewed" && result.kind !== "busy").length, busy: results.filter((result) => result.kind === "busy").length, heldMs });
  } catch (error) {
    say({ kind: "error", message: `the renew keeper's renew failed: ${message(error)}` });
  } finally {
    renewing = false;
  }
}

async function stop(): Promise<void> {
  if (closed) return;
  closed = true;
  clearInterval(timer);
  await store?.close().catch(() => undefined);
  process.exit(0);
}

try {
  store = await openPostgresStore({ url: data.url, schema: data.schema, role: "runner", poolSize: 1, env: {} });
  if (closed) await store.close().catch(() => undefined);
  else say({ kind: "ready" });
} catch (error) {
  say({ kind: "error", message: `the renew keeper could not open the store: ${message(error)}` });
  clearInterval(timer);
}
