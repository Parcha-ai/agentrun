// `agentrun-serve runner --check`: the runner's environment contract, checked and printed by name, never by value. A
// runner on a disk of its own (disk-free.ts) gets everything it needs from its environment and its store, so a name its
// launcher dropped is a run that fails at its claim, or a model request that goes to the wrong place. The check says
// each gap before that, and fails closed: any gap exits 1. What it reads:
//
// - the store: AGENTRUN_STORE_URL opens, at a schema this runner knows (else a SQLite store in --data, the server's own).
//   A store its server has yet to set up, or to upgrade to this runner's schema (a runner checked while its server
//   migrates), is waited for, up to AGENTRUN_CHECK_STORE_WAIT; any other store that does not open is a gap at once;
// - the seal key: AGENTRUN_SEAL_KEY (else the key file in --data) is the one the store's secrets are sealed under;
// - the server's run-facing names: every one the server held at its last start (it keeps their names, never their values,
//   in the store: RUN_ENV_KEY), the runner holds too. These are what a run's claim reads from its runner's environment:
//   model, tool and box keys, the Archil settings, each box provider's settings, the tiers' models (AGENT_MODEL,
//   AGENT_MODEL_FAST, AGENT_MODEL_STRONG, AGENT_MODEL_CODEX, AGENT_MODEL_PI) and each one's *_PRICE, AGENTRUN_BOX_ALLOW and the upstreams a model or a tool is sent to
//   (*_BASE_URL, *_API_URL). A server older than this release says none: then that part is skipped, said, and fails
//   nothing;
// - forwarder targets: each upstream the runner holds that names this machine's loopback (a forwarder beside the runner,
//   such as a model gateway's) answers a TCP connect.
//
// A runner that holds the server's own secrets (its API tokens and key) is warned: a runner never needs them.
import { connect } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { PROVIDERS } from "@parcha/agentrun-computer";
import { ARCHIL_PLACEMENT_ENV, ARCHIL_SETTINGS_ENV } from "../archil-settings.js";
import { BOX_ALLOW_ENV } from "../box-settings.js";
import { TOOL_KEY_ROWS } from "../key-words.js";
import { PRIVATE_HOSTS_ENV } from "../mcp-private-hosts.js";
import { HARNESS_MODULES_SETTING, HARNESS_RECIPES_SETTING } from "../harness-table.js";
import { GATEWAY_IDS_ENV } from "../model-gateway.js";
import { HARNESS_MODEL_ENV } from "../harness.js";
import { hostModelPrices, MODEL_PRICES_ENV, type PriceNote, priceFingerprint } from "../model-prices.js";
import { BOX_CPUS_ENV, BOX_MAX_TUNNELS_ENV, BOX_MEMORY_ENV, BOX_PIDS_ENV, DOCKER_IMAGE_ENV, DOCKER_IMAGES_ENV, MCP_ALLOW_LOOPBACK_ENV } from "../start-switches.js";
import { type Interfaces, RELAY_PUBLIC_KEY_ENV, RELAY_SIGNING_KEY_ENV, relayCheckOf, RelayKeyRefused, relayKeyWords, RunnerLiveRefused, runnerLiveOf } from "../live-reach.js";
import { bootSealKey } from "../seal-key.js";
import { SECRET_NAMES } from "../secrets.js";
import { durationMs } from "../print.js";
import { SchemaVersionUnknown, type Settings, type Store, StoreAwaitsServer } from "../store/store.js";
import { notASealKey, SEAL_KEY_ENV, sealKeyOf } from "../tool-keys.js";
import { LAUNCH_HOOK_SECRET_ENV } from "../trigger-launch-hook.js";
import { EMAIL_HOOK_SECRET_ENV } from "../email-hook.js";
import { WEBHOOK_SECRET_ENV } from "../webhooks.js";
import { PHONE_CALLS_ENV } from "../phone-calls.js";

/** The store.settings key a server keeps the names of its run-facing environment under at each start: `{ v: 1, names }`. */
export const RUN_ENV_KEY = "server.run_env";
export const STORE_URL_ENV = "AGENTRUN_STORE_URL";
/** The most connections a Postgres store holds at once; its start refuses a value that is no size (store/open.ts). */
const POOL_SIZE_ENV = "AGENTRUN_STORE_POOL_SIZE";

/** The server's own secrets: never a runner's (runner/main.ts RUNNER_ONLY keeps them from its runs, too). */
const SERVER_ONLY: readonly string[] = ["AGENTRUN_TOKEN", "AGENTRUN_TOKENS", "AGENTRUN_API_KEY", LAUNCH_HOOK_SECRET_ENV, EMAIL_HOOK_SECRET_ENV, WEBHOOK_SECRET_ENV, RELAY_SIGNING_KEY_ENV, PHONE_CALLS_ENV];
/** Names that are neither the server's run-facing environment nor the runner's: its own store and key (checked on their
 *  own), the server's secrets, and a client's address of the server. */
const NOT_RUN_FACING = new Set([...SERVER_ONLY, STORE_URL_ENV, SEAL_KEY_ENV, "AGENTRUN_BASE_URL"]);
/** An upstream a model or a tool is sent to, by its name's end. */
const UPSTREAM = /_(?:BASE_URL|API_URL)$/;

/** The fixed run-facing names: every secret the launcher hands over but the server's own, each tool key, each box
 *  provider's keys and settings by their environment names, the Archil settings, the default model and the boxes'
 *  network allow-list, and the operator's bound on owners' private hosts (each dial reads it from the process that dials). */
const FIXED: ReadonlySet<string> = new Set([
  ...SECRET_NAMES,
  ...TOOL_KEY_ROWS.flatMap((row) => row.fields as readonly string[]),
  ...PROVIDERS.flatMap((provider) => provider.keys.map((key) => key.name)),
  ...Object.values(ARCHIL_SETTINGS_ENV),
  ARCHIL_PLACEMENT_ENV,
  // The model of each tier (model.ts TIER_ENV): the default, and the fast and strong ones a subagent may pick.
  "AGENT_MODEL",
  "AGENT_MODEL_FAST",
  "AGENT_MODEL_STRONG",
  // And a harness's own default (harness.ts HARNESS_MODEL_ENV: AGENT_MODEL_CODEX, AGENT_MODEL_PI).
  ...Object.values(HARNESS_MODEL_ENV),
  // And each one's price (model.ts gatewayPrices): a runner prices its runs from its own environment, so one without the
  // server's price would bill and cap them at another.
  ...["AGENT_MODEL", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", ...Object.values(HARNESS_MODEL_ENV)].map((name) => `${name}_PRICE`),
  BOX_ALLOW_ENV,
  PRIVATE_HOSTS_ENV,
  // How a gateway is sent a model id (model-gateway.ts), and whether runs may reach an MCP server on loopback: each read
  // from the environment of the process that runs the run.
  GATEWAY_IDS_ENV,
  MCP_ALLOW_LOOPBACK_ENV,
  // The harness modules a server loads (harness-table.ts): a runner without them claims their runs and has no harness to
  // run them on.
  HARNESS_MODULES_SETTING,
  // And the harness recipes it runs (harness-table.ts), for the same reason.
  HARNESS_RECIPES_SETTING,
  // A Docker computer's image, size and egress proxy cap are read where the run's computer starts, on the runner.
  DOCKER_IMAGE_ENV,
  DOCKER_IMAGES_ENV,
  BOX_CPUS_ENV,
  BOX_MEMORY_ENV,
  BOX_PIDS_ENV,
  BOX_MAX_TUNNELS_ENV,
].filter((name) => !NOT_RUN_FACING.has(name)));

/** Whether `name` is one a run's claim reads from its runner's environment (FIXED, or an upstream's address). */
export const runFacing = (name: string): boolean => !NOT_RUN_FACING.has(name) && (FIXED.has(name) || UPSTREAM.test(name));

/** The run-facing names `read` holds, sorted: of FIXED and of `listed` (the environment's own names, for its upstreams). */
export function runFacingNames(read: (name: string) => string | undefined, listed: Iterable<string>): string[] {
  const names = new Set([...FIXED, ...[...listed].filter(runFacing)]);
  return [...names].filter((name) => Boolean(read(name)?.trim())).sort();
}

/** The server's start: the names of its run-facing environment, replacing the last start's, and what it holds of the host's
 *  model price map (MODEL_PRICES_ENV: how many models and a fingerprint, `null` for none), which is no name in the list: a
 *  runner of an earlier release refuses to start when it lacks a name its server lists, and reads the list alone, so the
 *  map's presence is said beside it, where only a runner that prices from the map reads it (priceMapRow). Names and
 *  fingerprints only, never a value. */
export async function recordRunEnv(store: { settings: Pick<Settings, "put"> }, names: readonly string[], prices: PriceNote = null): Promise<void> {
  await store.settings.put(RUN_ENV_KEY, { v: 1, names: [...names], prices });
}

/** The names the server kept at its last start (recordRunEnv), or undefined when it kept none (a server older than this). */
export async function serverRunEnv(store: { settings: Pick<Settings, "get"> }): Promise<string[] | undefined> {
  const kept = await store.settings.get(RUN_ENV_KEY);
  const names = typeof kept === "object" && kept !== null ? (kept as { names?: unknown }).names : undefined;
  return Array.isArray(names) ? names.filter((name): name is string => typeof name === "string") : undefined;
}

/** What the server said of its price map at its last start (recordRunEnv): `undefined` when it said nothing (a server of an
 *  earlier release, or none started), `null` for no map, else how many models and the fingerprint. */
export async function serverPriceNote(store: { settings: Pick<Settings, "get"> }): Promise<PriceNote | undefined> {
  const kept = await store.settings.get(RUN_ENV_KEY);
  if (typeof kept !== "object" || kept === null || !("prices" in kept)) return undefined;
  const said = (kept as { prices?: unknown }).prices;
  if (said === null) return null;
  const { models, fingerprint } = (typeof said === "object" ? said : {}) as { models?: unknown; fingerprint?: unknown };
  return typeof models === "number" && typeof fingerprint === "string" ? { models, fingerprint } : undefined;
}

/** One line of the check: a name (or what it checked, for the heartbeat) and its state, with why. Never a value. */
export type CheckRow = { readonly state: "ok" | "missing" | "bad" | "skipped" | "warn"; readonly name: string; readonly why: string };
/** States that fail the check. */
export const failing = (row: CheckRow): boolean => row.state === "missing" || row.state === "bad";

export interface RunnerEnvCheckOptions {
  /** --data, when given: a SQLite store and the seal key's file are read there when the environment names neither. */
  readonly dataDir?: string;
  /** The runner's environment (AGENTRUN_STORE_SCHEMA and every name it lists). */
  readonly env: NodeJS.ProcessEnv;
  /** A name's value as the runner would read it: its secret handed over by the launcher, else its environment's. */
  readonly read: (name: string) => string | undefined;
  /** Whether a TCP connect to `host`:`port` is answered within `ms` (a test's stand-in). */
  readonly answers?: (host: string, port: number, ms: number) => Promise<boolean>;
  /** This machine's network interfaces (a test's stand-in), for AGENTRUN_RUNNER_LIVE_HOST given as an IPv4 block. */
  readonly interfaces?: Interfaces;
  /** Whether a store its server has yet to set up or upgrade is waited for, up to STORE_WAIT_ENV: the start's gate
 *  (`--check --env`, run once before the runner starts). Else it is a gap at once: a readiness check is run again. */
  readonly waitForServer?: boolean;
  /** A line said while the check waits (the store waiting for its server), before its rows. */
  readonly say?: (line: string) => void;
}

/** How long the check waits for a store its server has yet to set up or upgrade, as a duration ("90s", "2m"). */
export const STORE_WAIT_ENV = "AGENTRUN_CHECK_STORE_WAIT";
/** The wait when STORE_WAIT_ENV does not say: a server's migration lands within it, and the check (its first open, the
 *  wait, its other rows) still ends inside the 120 s a supervisor may give it. */
export const STORE_WAIT_DEFAULT = "90s";
/** How often the check tries such a store again; a wait shorter than twice this tries again halfway through it. */
export const STORE_RETRY_MS = 2_000;

/** The store waited for and still not open at the wait's end: its last refusal is the cause. */
class StoreWaitOver extends Error {
  constructor(waitMs: number, last: unknown) {
    super(`this check waited ${waitMs / 1000} s for its server: ${(last as Error)?.message ?? String(last)}`, { cause: last });
  }
}

/** Whether the runner's refusal is the server's to clear, as its start reads it (main.ts runnerMain, exit 3): a store its
 *  server has yet to upgrade (StoreAwaitsServer), or to set up (SchemaVersionUnknown with no schema found). */
const serverPending = (error: unknown): boolean => {
  const cause = (error as Error)?.cause;
  return cause instanceof StoreAwaitsServer || (cause instanceof SchemaVersionUnknown && cause.found === null);
};

/** What `open` opens, tried again every STORE_RETRY_MS (or half the wait, when that is shorter, so any wait tries again
 *  inside it) while its refusal is the server's to clear (serverPending), for up to `waitMs` from that first refusal;
 *  StoreWaitOver past it. Each try is bounded by what is left of the wait: one still
 *  going at its end is let go, and the store it opens later closed. Any other refusal (a connection error among them) is
 *  thrown at once. */
export async function openOnceUpgraded(open: () => Promise<{ store: Store; kind: string; schema: number }>, waitMs: number, say: (line: string) => void): Promise<{ store: Store; kind: string; schema: number }> {
  let last: unknown;
  try {
    return await open();
  } catch (error) {
    if (!serverPending(error) || waitMs <= 0) throw error;
    last = error;
  }
  const every = Math.min(STORE_RETRY_MS, waitMs / 2);
  say(`${STORE_URL_ENV}: the store waits for its server to set it up or upgrade it: tried again every ${every / 1000} s for up to ${waitMs / 1000} s (${STORE_WAIT_ENV})`);
  const deadline = Date.now() + waitMs;
  for (;;) {
    await sleep(Math.min(every, Math.max(0, deadline - Date.now())));
    const left = deadline - Date.now();
    if (left <= 0) break;
    const attempt = open();
    let timer: NodeJS.Timeout | undefined;
    const over = new Promise<"over">((resolve) => (timer = setTimeout(() => resolve("over"), left)));
    try {
      const opened = await Promise.race([attempt, over]);
      if (opened !== "over") return opened;
      void attempt.then(({ store }) => store.close()).catch(() => undefined);
      break;
    } catch (error) {
      if (!serverPending(error)) throw error;
      last = error;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new StoreWaitOver(waitMs, last);
}

/** How long a forwarder has to answer the check's connect. */
export const FORWARDER_MS = 2_000;

/** Whether `host`:`port` takes a TCP connection within `ms`. */
export function tcpAnswers(host: string, port: number, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(ms, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

const LOOPBACK_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;

/** `value`'s host and port when it is an http(s) URL on this machine's loopback, else undefined. */
export function loopbackTarget(value: string): { host: string; port: number } | undefined {
  const url = URL.parse(value.trim());
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:") || !LOOPBACK_HOST.test(url.hostname)) return undefined;
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  return { host: url.hostname.replace(/^\[|\]$/g, ""), port };
}

/** `text` with the store URL and its password taken out: a driver's error may quote what it was given. */
function withoutUrl(text: string, url: string | undefined): string {
  if (!url) return text;
  let out = text.split(url).join(`<${STORE_URL_ENV}>`);
  const password = URL.parse(url)?.password;
  if (password) for (const form of new Set([password, decodeURIComponent(password)])) if (form.length >= 4) out = out.split(form).join("<password>");
  return out;
}

/** The price map's row (MODEL_PRICES_ENV), where the runner or the server holds one: a run is priced, and its cap kept,
 *  by the runner's own map; the server's map only decides whether the run may start. So two maps that differ can start a run the
 *  runner then prices otherwise. Said by how many models
 *  and a fingerprint, never a price, and by which side to fix. A map that does not read is `bad` (the runner cannot price
 *  from it). Every difference is a `warn`, never a failure: the server's note is written once, at its start, and the map
 *  changes with every model launch, so a runner that refused a difference would crash-loop whenever it came up before its
 *  server (a new image rolled out runners first), when an earlier runner is restarted or moved beside a newer server, and
 *  on a rollback. The warning is said again in the runner's own log at its start (priceMapStartWarning). */
export function priceMapRow(env: NodeJS.ProcessEnv, said: PriceNote | undefined, serverKnown: boolean): CheckRow | undefined {
  const held = hostModelPrices(env);
  if (held !== undefined && "issue" in held) return { state: "bad", name: MODEL_PRICES_ENV, why: held.issue };
  const mine = held === undefined ? null : { models: held.prices.size, fingerprint: priceFingerprint(held.prices) };
  const words = (note: PriceNote) => (note === null ? "no map" : `${note.models} models, fingerprint ${note.fingerprint}`);
  if (!serverKnown) return mine === null ? undefined : { state: "skipped", name: MODEL_PRICES_ENV, why: `${words(mine)} here; the server's store was not read, so it is not compared with the server's` };
  if (said === undefined) return mine === null ? undefined : { state: "warn", name: MODEL_PRICES_ENV, why: `${words(mine)} here, and the server has not said whether it holds one (a server older than this runner): a run is priced here, and its cap kept, by this map, while the server decides whether it may start without it, until the server is of this release and holds the same map` };
  if (mine === null && said === null) return undefined;
  if (mine === null) return { state: "warn", name: MODEL_PRICES_ENV, why: `the server holds a model price map (${words(said)}) and this runner holds none: its runs are priced, and their caps kept, from the catalog while the server lets them start by the map. Hand this runner the server's ${MODEL_PRICES_ENV}, or restart the server if its map is the older one` };
  if (said === null) return { state: "warn", name: MODEL_PRICES_ENV, why: `this runner holds a model price map (${words(mine)}) and the server's last start held none: a run is priced here, and its cap kept, by prices the server did not hold at its start. Set it on the server and restart it, or take it off this runner` };
  if (said.fingerprint !== mine.fingerprint) return { state: "warn", name: MODEL_PRICES_ENV, why: `this runner's model price map (${words(mine)}) is not the one the server held at its last start (${words(said)}): a run the server lets start is priced, and its cap kept, by this runner's map until they are the same. Restart the server if this runner's is the newer, or give this runner the server's ${MODEL_PRICES_ENV}` };
  return { state: "ok", name: MODEL_PRICES_ENV, why: `the server's model price map and this runner's are the same (${words(mine)})` };
}

/** The words a runner says in its own log at its start about its price map, or undefined when there is nothing to say (no
 *  map on either side, or the same map): priceMapRow's, for a row that is not ok. Counts and fingerprints, never a price. */
export async function priceMapStartWarning(store: { settings: Pick<Settings, "get"> }, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const row = priceMapRow({ [MODEL_PRICES_ENV]: env[MODEL_PRICES_ENV] }, await serverPriceNote(store), true);
  return row && row.state !== "ok" && row.state !== "skipped" ? `${row.name}: ${row.why}` : undefined;
}

/** The runner's environment checked (the header's contract), one row per name. The store is opened as a runner, with a
 *  pool of one, and closed before this returns. */
export async function checkRunnerEnv(options: RunnerEnvCheckOptions): Promise<CheckRow[]> {
  const { env, read } = options;
  const answers = options.answers ?? tcpAnswers;
  const rows: CheckRow[] = [];
  const url = read(STORE_URL_ENV)?.trim() || undefined;
  const dataDir = options.dataDir ?? process.cwd();
  let store: Store | undefined;
  const waitMs = durationMs(env[STORE_WAIT_ENV]?.trim() || STORE_WAIT_DEFAULT);
  if (waitMs === undefined) rows.push({ state: "bad", name: STORE_WAIT_ENV, why: `not a duration ("90s", "500ms", "2m"): how long this check waits for a store its server has yet to upgrade` });
  if (!url && options.dataDir === undefined) {
    rows.push({ state: "missing", name: STORE_URL_ENV, why: "the store's URL: unset, and no --data to find a SQLite store in" });
  } else {
    // The check opens its store with a pool of one, so a pool size the runner's own start refuses (open.ts, on either
    // store) is checked as given first: a runner whose start would fail never passes this check.
    const { storePoolSize } = await import("../store/open.js");
    try {
      storePoolSize(env);
    } catch (error) {
      rows.push({ state: "bad", name: POOL_SIZE_ENV, why: `the runner's store does not open with it: ${(error as Error)?.message ?? String(error)}` });
    }
    try {
      // Read when the check runs: the server imports this module for its names alone, never the runner's start.
      const { openRunnerStore } = await import("./main.js");
      const opened = await openOnceUpgraded(() => openRunnerStore(dataDir, { ...env, [POOL_SIZE_ENV]: "1" }, () => {}, url), options.waitForServer ? (waitMs ?? 0) : 0, options.say ?? (() => {}));
      store = opened.store;
      rows.push({ state: "ok", name: STORE_URL_ENV, why: url ? `the store opens: ${opened.kind}, schema v${opened.schema}` : "unset: the store is SQLite in the data directory, which is the server's" });
    } catch (error) {
      const why = withoutUrl((error as Error)?.message ?? String(error), url);
      rows.push({ state: url ? "bad" : "missing", name: STORE_URL_ENV, why: url ? `the store does not open: ${why}` : `unset, and the data directory holds no store a runner can open: ${why}` });
    }
  }
  try {
    const given = read(SEAL_KEY_ENV)?.trim() || undefined;
    if (store) {
      try {
        const seal = await bootSealKey(store, dataDir, { given, role: "runner", write: false, say: () => {} });
        seal?.release();
        rows.push(seal ? { state: "ok", name: SEAL_KEY_ENV, why: given ? "the store's seal key" : "unset: the store's seal key is the one in the data directory" } : { state: "missing", name: SEAL_KEY_ENV, why: "the seal key: unset, and none in the data directory" });
      } catch (error) {
        rows.push({ state: given ? "bad" : "missing", name: SEAL_KEY_ENV, why: (error as Error)?.message ?? String(error) });
      }
    } else if (given && !sealKeyOf(given)) {
      // A key's shape needs no store: one that is not a key is bad here as the start refuses it, by length, never its value.
      rows.push({ state: "bad", name: SEAL_KEY_ENV, why: `set, but ${notASealKey(given)}` });
    } else rows.push(given ? { state: "skipped", name: SEAL_KEY_ENV, why: "set, and not checked against the store, which did not open" } : { state: "missing", name: SEAL_KEY_ENV, why: "the seal key the store's secrets are sealed under: unset" });

    const names = store ? await serverRunEnv(store) : undefined;
    if (!store) rows.push({ state: "skipped", name: RUN_ENV_KEY, why: "the server's run-facing names are read from the store, which did not open" });
    else if (names === undefined) rows.push({ state: "skipped", name: RUN_ENV_KEY, why: "the server has not said its run-facing names in this store (a server older than this runner): start the server of this release first" });
    else for (const name of names) rows.push(read(name)?.trim() ? { state: "ok", name, why: "the server holds it, and so does this runner" } : { state: "missing", name, why: "the server holds it and a run's claim reads it here: hand it to this runner too" });
    const priceRow = priceMapRow({ [MODEL_PRICES_ENV]: read(MODEL_PRICES_ENV) }, store ? await serverPriceNote(store) : undefined, store !== undefined);
    if (priceRow) rows.push(priceRow);
  } finally {
    await store?.close().catch(() => undefined);
  }

  const listed = Object.keys(env);
  for (const name of [...new Set(listed)].filter((one) => runFacing(one) && UPSTREAM.test(one)).sort()) {
    const value = read(name);
    const target = value ? loopbackTarget(value) : undefined;
    if (!target) continue;
    rows.push((await answers(target.host, target.port, FORWARDER_MS)) ? { state: "ok", name, why: "on this machine's loopback, and a forwarder answers there" } : { state: "bad", name, why: `on this machine's loopback, and nothing answers there within ${FORWARDER_MS / 1000} s: start its forwarder` });
  }
  for (const name of SERVER_ONLY) if (read(name)?.trim()) rows.push({ state: "warn", name, why: "the server's own secret: a runner never needs it, so leave it off the runner" });
  const liveRow = liveHostRow(env, options.interfaces);
  if (liveRow) rows.push(liveRow);
  const relayRow = relayPublicKeyRow(env);
  if (relayRow) rows.push(relayRow);
  return rows;
}

/** AGENTRUN_RELAY_PUBLIC_KEY's row, where it is set: ok, with how many keys and their types, where it holds Ed25519 or
 *  ML-DSA-65 public keys (this runner then takes the server's signed proofs alone), bad where live-reach.ts relayCheckOf
 *  refuses it (a private key among them, text outside the PEM blocks, a key held twice, too many). Never a key. */
function relayPublicKeyRow(env: NodeJS.ProcessEnv): CheckRow | undefined {
  if (!env[RELAY_PUBLIC_KEY_ENV]?.trim()) return undefined;
  try {
    const keys = relayCheckOf(env, Buffer.alloc(32)).publicKeys ?? [];
    const held = `${keys.length} public key${keys.length === 1 ? "" : "s"} (${keys.map(relayKeyWords).join(", ")})`;
    return { state: "ok", name: RELAY_PUBLIC_KEY_ENV, why: `${held}: this runner takes the server's signed proofs under ${keys.length === 1 ? "it" : "any of them"} alone, and refuses an HMAC proof` };
  } catch (error) {
    if (error instanceof RelayKeyRefused) return { state: "bad", name: RELAY_PUBLIC_KEY_ENV, why: error.message };
    throw error;
  }
}

/** AGENTRUN_RUNNER_LIVE_HOST's row, where it is set: the host the server reaches this runner at (an address, never a
 *  secret); warn where it names no host; bad where an IPv4 block holds none or several of this machine's addresses (live-reach.ts runnerLiveOf). */
function liveHostRow(env: NodeJS.ProcessEnv, interfaces?: Interfaces): CheckRow | undefined {
  const name = "AGENTRUN_RUNNER_LIVE_HOST";
  if (!env[name]?.trim()) return undefined;
  try {
    // The keys are not read here (the public key has its own row): the host and bind alone are handed over.
    const live = runnerLiveOf({ AGENTRUN_RUNNER_LIVE_HOST: env.AGENTRUN_RUNNER_LIVE_HOST, AGENTRUN_RUNNER_LIVE_BIND: env.AGENTRUN_RUNNER_LIVE_BIND }, Buffer.alloc(32), interfaces);
    return live
      ? { state: "ok", name, why: `the server reaches this runner's relay and viewers at ${live.host}` }
      : { state: "warn", name, why: "not a host name, an IPv4 address or an IPv4 block other than loopback: this runner's relay and viewers stay on loopback, where a server on another host cannot reach them" };
  } catch (error) {
    if (error instanceof RunnerLiveRefused) return { state: "bad", name, why: error.message };
    throw error;
  }
}

/** The check's lines: one per row (its state, its name, why), then the outcome. */
export function checkLines(rows: readonly CheckRow[]): { lines: string[]; ok: boolean } {
  const width = Math.max(0, ...rows.map((row) => row.name.length));
  const lines = rows.map((row) => `${row.state.padEnd(7)} ${row.name.padEnd(width)}  ${row.why}`);
  const gaps = rows.filter(failing);
  lines.push(gaps.length === 0 ? `Runner environment: complete (${rows.filter((row) => row.state === "ok").length} ok)` : `Runner environment: ${gaps.length} gap${gaps.length === 1 ? "" : "s"}: ${gaps.map((row) => row.name).join(", ")}`);
  return { lines, ok: gaps.length === 0 };
}
