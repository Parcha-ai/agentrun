// EXPERIMENTAL (AGENTRUN_EXPERIMENTAL_CODEX_TUI=1, a run started with `pane: "codex"`, pane-loop.ts): a pane's live Codex
// session, for the person's own Codex TUI to attach to through the server (agent-attach.ts).
//
// Three places: the TUI on the person's machine is a client alone; the agent loop is `codex app-server`, headless, on the
// runner in the pane's jail (pane-jail.ts: its install to read, its home and folder to write, its proxy, bridge and MCP
// ports to connect to, none of the runner's environment), at the attach pin (ATTACH_CODEX_VERSION, checked against its
// npm integrity); every command runs in a sandbox, never here. Codex's only execution environment is `codex exec-server --listen stdio` started in the sandbox
// through its computer client (process.start / write / read), behind a loopback WebSocket that the session's
// environments.toml names (`include_local = false`).
//
// The sandbox is disposable: made when the session first needs one (sharedBox), with the run's folder mounted, and let go
// once nothing has been asked of it for a while. Codex connects its environment again when it next runs a command, and a
// new sandbox is made for that. Nothing of the session lives in a sandbox: its threads are in Codex's home on the runner
// (`home`, which the pane keeps across claims), its files in the run's folder.
//
// Its model requests go through a model proxy of the run's own (the kernel's startModelProxy, Codex's policy), admitted
// and booked by the pane's booking (`hooks`): on the run's ledger and under its cap. The proxy holds the provider's
// credential; Codex holds only the proxy's key.
//
// The session answers on the front's ephemeral port (codex-front.ts) behind a capability token minted here (32 random
// bytes): handed over sealed under the run's claim (`hand`), checked by the front, held in this process's memory alone.
// app-server listens on nothing: it speaks on its stdin and stdout (`--listen stdio://`), one connection the front
// shares among the TUIs it lets in (codex-upstream.ts).
import { randomBytes, timingSafeEqual } from "node:crypto";
import { execFile, type ChildProcess } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { startUpstream } from "./codex-upstream.js";
import { IMAGE_ENV_FILE, type CallOptions, type ComputerClient } from "@parcha/agentrun-computer";
import type { codexPolicy as CodexPolicy } from "@parcha/agentrun-harness-codex";
import { excludedName, SHELL_ENVIRONMENT_POLICY } from "@parcha/agentrun-harness-codex/facts";
import { ProxyRefusal, type ModelProxyHooks, type ProviderPolicy, type ProxyRequestContext } from "@parcha/agentrun-kernel/host";
import type { AttachHandover } from "../agent-attach.js";
import { CODEX_CLI } from "../attach-clis.js";
import { npmEnv } from "../harness-install.js";
import { codexRelay, GRANT_MS, secretRun } from "../onepassword/codex-secrets.js";
import type { PaneSecrets } from "../onepassword/pane-secrets.js";
import { CommandOutcomeUnknown, SESSION_GONE, type SessionEnd, startCodexFront } from "./codex-front.js";
import { checkPaneFiles, holdNetwork, installOf, jailRefusal, PANE_JAIL, paneIsolation, paneIsolationLine, portOf, spawnPane } from "./pane-jail.js";
import { activityClock, type ActivityClock } from "./activity-clock.js";
import type { PaneCommon } from "./pane-drivers.js";
import type { PaneGithub } from "./pane-bridge.js";
import { heldRedactor, keepText } from "./redact.js";
import { proxyLogLine } from "./proxy-log.js";
import type { SubagentPolicy } from "../subagents-setting.js";

/** Where the session's process works: the sandbox's folder, the run's folder mounted. */
export const BOX_CWD = "/workspace";

/** How long a sandbox stays with nothing asked of it before the session lets it go. */
export const BOX_IDLE_MS = 5 * 60_000;

/** The run's model route, as the codex harness would run on it (adapter-run-spec.ts route): the model's id, the provider
 *  (origin and credential), its price, and whether it bills a ChatGPT plan. */
export type CodexAttachModel = {
  readonly model: string;
  readonly origin: string;
  readonly credential: () => string | Promise<string>;
  readonly plan?: boolean;
  readonly price?: (model: string, usage: { input: number; output: number; cacheRead: number; cacheWrite: number }) => number | null;
  /** The route's own upstream, for a model it translates onto the wire; absent, the network. */
  readonly fetch?: typeof fetch;
  /** The host's headers on every request (a gateway's spend tags). */
  readonly headers?: Readonly<Record<string, string>>; readonly gateway?: "litellm";
};

/** A sandbox the session uses, made for it: its protocol client, and its release (it is deleted). */
export type CodexBox = { readonly client: ComputerClient; release(): Promise<void> };

export type CodexAttachOptions = {
  readonly serverFacts: PaneCommon["serverFacts"];
  readonly claim: PaneCommon["claim"];
  readonly paneSlot?: PaneCommon["paneSlot"];
  readonly runId: string;
  /** A new sandbox, made now, the run's folder mounted at BOX_CWD: asked when the session needs one and has none. `lost`
   *  is told, with serve's words, when its provider is found to have lost it: the session lets it go then, so the next
   *  need makes a new one (nothing found the loss inside a tool call of the run's, where one is started in its place). */
  readonly makeBox: (lost: (words: string) => void) => Promise<CodexBox>;
  /** Codex's home on the runner (CODEX_HOME): its threads under sessions/, kept by the caller. Never removed here. */
  readonly home: string;
  /** A private folder of this claim's: app-server's working folder. Removed at the stop. */
  readonly dir: string;
  readonly model: CodexAttachModel;
  /** The pane's booking of each model request. */
  readonly hooks: ModelProxyHooks;
  /** Where the session listens: the runner's live bind and host when it is on another host than its server
   *  (live-reach.ts); loopback otherwise. */
  readonly live?: { readonly host: string; readonly bind: string };
  /** The session handed over under the run's claim, and taken back (agent-attach.ts). */
  readonly hand: { put(handover: AttachHandover): Promise<boolean>; drop(): Promise<void> };
  /** The session's activity clock, shared with the caller's own uses (its model requests). Default: a clock of its own. */
  readonly clock?: ActivityClock;
  /** The keys the owner granted the pane's agent (onepassword/pane-secrets.ts): a command Codex or a person runs that asks
   *  for them with `agentrun-secret` gets them, and every value is cut from what commands print (codex-secrets.ts). None:
   *  every such command is refused, saying why. */
  readonly secrets?: PaneSecrets;
  /** The run's operator GitHub tokens (operator-github.ts), for a run launched with `github: "operator"`: each command
   *  Codex or a person runs gets the token's variables in its own process's environment, and every token handed is cut
   *  from what commands print (codex-secrets.ts). None (no opt-in, or a bash policy): no command gets a token. */
  readonly github?: PaneGithub;
  /** How long a sandbox stays with nothing worked on the clock. Default BOX_IDLE_MS. */
  readonly boxIdleMs?: number;
  /** The PATH Codex runs with. */
  readonly path?: string;
  /** The run's one redactor: a provider's own words in an error pass through it. */
  readonly redact?: (text: string) => string;
  readonly log?: (line: string) => void;
  /** The run's effort (low, medium, high): the session's reasoning effort, as the TUI shows it. */
  readonly effort?: string;
  /** For tests: the Codex binary (else the pinned one, fetched and checked), and the box's (else fetched and checked in the box). */
  readonly binary?: string;
  readonly boxBinary?: string;
  /** For tests: the pane's jail program (else the image's, PANE_JAIL). app-server runs under `<jail> pane ...` wherever
   *  the jail holds (pane-jail.ts paneIsolation), and without it only for what the host can't give. */
  readonly jail?: string;
  /** For tests: the policy maker (else Codex's own, from the codex harness's package). */
  readonly policy?: (tools: readonly string[]) => ProviderPolicy;
  /** Whether the session's Codex may start sub-agents, and how many (pane-drivers.ts PaneCommon.subagents). Absent or
   *  off: none, its config and policy as before the setting. */
  readonly subagents?: SubagentPolicy;
  /** EXPERIMENTAL: words every thread of the session is given (Codex's developer_instructions): the agent's own
   *  instructions, then what the pane's claim found or made of the agent's repository (agent-repo.ts cloneAgentRepo), and
   *  how work leaves it. */
  readonly instructions?: string;
  /** The run's computer has open egress (its launch's `egress`, or one this server does not read): the session reads no
   *  instructions or settings from the box's folder (sessionConfig `openEgress`). */
  readonly openEgress?: boolean;
  /** EXPERIMENTAL: the agentrun MCP server (pane-mcp.ts) Codex is given as `[mcp_servers.agentrun]`: its URL, and its
   *  bearer token, handed to app-server in `tokenEnv` (never written to its config). */
  readonly mcp?: { readonly name: string; readonly url: string; readonly tokenEnv: string; readonly token: string; readonly toolTimeoutSec?: number; /** The agent's own MCP servers the pane serves (PaneMcp.servers), each its own `[mcp_servers.<name>]`, behind the same token. */ readonly servers?: readonly { readonly name: string; readonly url: string }[] };
};

/** A started session: its stop, and its end of its own (app-server exited when nobody stopped it), with why. */
/** `stop(end)`: what attached clients are told (codex-front.ts SessionEnd; SESSION_GONE when not said). */
export type CodexAttach = { stop(end?: SessionEnd): Promise<void>; readonly ended: Promise<string> };

/** The most of app-server's own stderr lines a session puts in the run's log. */
const LOGGED = 200;

type CallResult<T> = { ok: true; value: T } | { ok: false; error?: unknown };
async function call<T>(client: ComputerClient, method: string, params: unknown, options?: CallOptions): Promise<T> {
  const r = (await (client.call as (m: string, p: unknown, o?: CallOptions) => Promise<CallResult<T>>)(method, params, options)) as CallResult<T>;
  if (!r.ok) throw new Error(`computer ${method}: ${JSON.stringify((r as { error?: unknown }).error ?? null).slice(0, 300)}`);
  return r.value;
}

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const unb64 = (s: string) => Buffer.from(s ?? "", "base64").toString("utf8");
const toml = (s: string) => JSON.stringify(s);

/** The Codex an attach session runs, on the runner and in the box: the release people run their own TUI at, so the TUI
 *  and its session speak one protocol (an older session makes the TUI warn, and a newer TUI's features go missing). Its
 *  own pin, apart from the codex harness's (the headless agent, tested at its own version): each platform package's npm
 *  integrity, checked before the tarball is unpacked. */
export const ATTACH_CODEX_VERSION = "0.172.0";
export const ATTACH_CODEX_INTEGRITY: Readonly<Record<string, string>> = {
  "@openai/codex-linux-x64": "sha512-YJq6Wz3PFXV5LZ0OQc3/o+gpM3pLmQ/8n8uM2zF/m0O/8zED+uSPT8Ln1KGRrqR8Q6eon9YdWlhueAunVTZ+eg==",
  "@openai/codex-linux-arm64": "sha512-qLH5VdeTkPlknWgKkU11IlGMyyxKXp9vcj65libT3Zp4P3Kt7gEbK4YDXlDBqWtA09+fGnIUpWERs6BaNo86DA==",
  "@openai/codex-darwin-x64": "sha512-hrL9NQwH9E0WqK8Yofqe6fipE1XDSXx/C2fwSOagXdTRcjYXOrfQ9fSCKaKZXr/xm43ATdsRSjGGAn8IJhGmhA==",
  "@openai/codex-darwin-arm64": "sha512-B239wE7pGeOmjylfqLymDIwuL4QgQR7pQZc5phHpZ3t8UVkno9AS3dNPEprm7AzZHw3kf2I6Uf+uOFfjGegELQ==",
};

/** Where an image carries the pinned Codex ahead of time (an E2B template made for Codex sessions): the platform
 *  package unpacked under `<BAKED_CODEX>/<version>/`, as the script below unpacks it under its root. */
export const BAKED_CODEX = "/opt/agentrun-codex";

/** Why npm could not fetch the package, for the script's stderr: npm's own code and summary from `--json`'s answer
 *  (pack.json; `--silent` prints nothing else), one line, cut of anything that could be a credential: a URL's user and
 *  password, its query, an npm token, an `_auth…` value. npm's `detail` (its config hints) is never shown. Single-quoted
 *  in the script, so it holds no single quote. */
const NPM_REASON = String.raw`let r = ""; try { const e = JSON.parse(require("fs").readFileSync("pack.json", "utf8")).error || {}; r = [e.code, e.summary].filter((x) => typeof x === "string" && x).join(": "); } catch {} r = (r || "no reason given").replace(/\s+/g, " ").replace(/([a-z][a-z0-9+.-]*:\/\/)[^\/\s@]*@/gi, "$1***@").replace(/(:\/\/[^\s?#]*)[?#]\S*/g, "$1").replace(/npm_[A-Za-z0-9]{20,}/g, "***").replace(/(_auth[A-Za-z]*\s*[=:]\s*)[^\s)]+/gi, "$1***").slice(0, 300); process.stdout.write("npm could not fetch the pinned Codex: " + r + "\n");`;

/** One rename, `$FROM` to `$TO`, that does nothing when `$TO` is already there: rename(2) refuses a folder that is not empty,
 *  so of fetches at once the first to rename puts its package in place and the rest use it. Nothing ever renames a
 *  package out of place, so a path printed stays good. */
const RENAME = String.raw`try { require("fs").renameSync(process.env.FROM, process.env.TO); } catch {}`;

/** The pinned Codex's platform package: the image's own copy under `baked` when it has this version, else fetched once
 *  per machine (a box, or the runner) with npm into `root` and checked against the pinned integrity before it is
 *  unpacked: a tarball that is not the pinned one never runs. Prints the binary's path. A baked copy is the image's,
 *  checked when the image was built; in a box it can only do what any program there can. */
export function boxCodexScript(version: string, integrity: Readonly<Record<string, string>>, root = '"$HOME/.agentrun-codex"', baked = JSON.stringify(BAKED_CODEX)): string {
  const pin = (p: string) => toml(integrity[`@openai/codex-${p}`] ?? "");
  return [
    "set -eu",
    'case "$(uname -s)-$(uname -m)" in',
    `  Linux-x86_64) T=x86_64-unknown-linux-musl; P=linux-x64; I=${pin("linux-x64")};;`,
    `  Linux-aarch64|Linux-arm64) T=aarch64-unknown-linux-musl; P=linux-arm64; I=${pin("linux-arm64")};;`,
    `  Darwin-x86_64) T=x86_64-apple-darwin; P=darwin-x64; I=${pin("darwin-x64")};;`,
    `  Darwin-arm64) T=aarch64-apple-darwin; P=darwin-arm64; I=${pin("darwin-arm64")};;`,
    '  *) echo "this machine runs no pinned Codex: $(uname -s) $(uname -m)" >&2; exit 3;;',
    "esac",
    // The server's image bakes with this script (scripts/bake-pane-codex.mjs), so its copy is under `pinned/`; the E2B
    // template (scripts/build-e2b-codex.mjs) unpacks npm's tarball in place, so its copy is under `package/`.
    `for O in ${baked}/${version}/pinned/vendor/$T/bin/codex ${baked}/${version}/package/vendor/$T/bin/codex; do`,
    '  if [ -x "$O" ]; then printf %s "$O"; exit 0; fi',
    "done",
    `D=${root}/${version}`,
    // `pinned/` only ever appears whole, by the one rename below. Earlier versions unpacked into `package/` in place, which
    // an interrupted fetch could leave half done: it is never read or moved, so a machine fetches once more.
    'B="$D/pinned/vendor/$T/bin/codex"',
    'if [ ! -x "$B" ]; then',
    // Each fetch in a folder of its own, removed at the end, so fetches at once (a runner's panes share the cache) never
    // touch each other's files; the package is put in place by one rename, and a fetch that finds one there uses it.
    '  mkdir -p "$D"',
    '  W=$(mktemp -d "$D/fetch.XXXXXX")',
    `  trap 'rm -rf "$W"' EXIT`,
    '  cd "$W"',
    `  S=0; npm pack --silent --json "@openai/codex@${version}-$P" > pack.json || S=$?`,
    // npm ended by a signal (128 plus its number: a machine's stop's SIGTERM is 143) exits with that status, so its caller
    // reads the stop (run-death.ts stopSignalled), never npm's own failure.
    '  if [ "$S" -gt 128 ]; then echo "npm was ended by signal $((S - 128))" >&2; exit "$S"; fi',
    '  if [ "$S" -ne 0 ]; then',
    `    node -e '${NPM_REASON}' >&2 || echo "npm could not fetch the pinned Codex" >&2`,
    "    exit 5",
    "  fi",
    '  GOT=$(node -e \'process.stdout.write(JSON.parse(require("fs").readFileSync("pack.json","utf8"))[0].integrity)\')',
    '  if [ -z "$I" ] || [ "$GOT" != "$I" ]; then echo "the Codex package fetched is not the pinned one ($GOT)" >&2; exit 4; fi',
    "  tar -xzf ./*.tgz",
    `  FROM="$W/package" TO="$D/pinned" node -e '${RENAME}'`,
    '  if [ ! -x "$B" ]; then echo "the pinned Codex could not be put in place at $D" >&2; exit 6; fi',
    "fi",
    'printf %s "$B"',
  ].join("\n");
}

/** The pinned Codex on the runner, fetched and checked as the box's is, kept under `cache` across sessions. */
export async function runnerCodex(cache: string): Promise<string> {
  return codexOnRunner(boxCodexScript(ATTACH_CODEX_VERSION, ATTACH_CODEX_INTEGRITY, JSON.stringify(cache)));
}

/** `script` run by bash on the runner, as runnerCodex runs its fetch: its stdout, else its failure in Codex's words, the
 *  process's own error kept as its `cause` (its exit code or signal: a machine's stop that ended it is read there,
 *  run-death.ts stopSignalled). */
export function codexOnRunner(script: string, timeoutMs = 300_000): Promise<string> {
  return new Promise((resolve, reject) => {
    // npm's environment (harness-install.ts npmEnv), never the runner's whole one: the script runs npm, node and tar.
    execFile("bash", ["-c", script], { timeout: timeoutMs, maxBuffer: 1 << 20, env: npmEnv(process.env) }, (error, stdout, stderr) => {
      if (error) reject(new Error(`Codex ${ATTACH_CODEX_VERSION} on the runner: ${String(stderr).trim().slice(-400) || error.message}`, { cause: error }));
      else resolve(String(stdout).trim());
    });
  });
}

async function boxCodex(client: ComputerClient, version: string, integrity: Readonly<Record<string, string>>, signal: AbortSignal): Promise<string> {
  const r = await call<{ exitCode: number | null; stdout: string; stderr: string; timedOut?: boolean }>(client, "exec.run", { argv: ["bash", "-lc", boxCodexScript(version, integrity)], timeoutMs: 300_000 }, { signal });
  if (r.exitCode !== 0) throw new Error(`Codex ${version} in the box: ${r.timedOut ? "timed out" : unb64(r.stderr).trim().slice(-400)}`);
  return unb64(r.stdout).trim();
}

/** A sandbox the session holds now, with its Codex, and the variables every model command in it is given: its services'
 *  (devServices) and the run's git identity (gitIdentity). */
type Held = { readonly client: ComputerClient; readonly codex: string; readonly env?: Readonly<Record<string, string>> };

/** The dev box image's services' variables a model command is given: where its PostgreSQL and Valkey (Redis's protocol)
 *  answer, as `agentrun-dev-services start` prints them. */
export const DEV_SERVICES_ENV: readonly string[] = Object.freeze(["DATABASE_URL", "REDIS_URL", "PGHOST", "PGPORT", "PGUSER"]);
/** Who a commit made in the box is by, unless the command names its own (`git commit --author`): the run, in a neutral
 *  name and an address no one receives mail at (.invalid), never a name the model makes up for itself. The person who
 *  attached is not known here: a run's caller is a credential's id. */
export function gitIdentity(runId: string): Record<string, string> {
  const id = runId.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 64);
  const name = `AgentRun run ${id}`;
  const email = `run-${id}@agentrun.invalid`;
  return { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
}

/** Where the dev box image has its services' helper (computer box/dev/install-dev.sh). */
export const DEV_SERVICES_HELPER = "/usr/local/bin/agentrun-dev-services";
/** How long the services' start may take: a first start makes the cluster. */
export const DEV_SERVICES_MS = 90_000;
/** The deadline of a services start over its wait (its stat, its start and its reads), and of its stop over its own. */
export const DEV_SERVICES_GRACE_MS = 10_000;
/** How long a hung start's stop may take: the helper's own wait for each server's end is half of it. */
export const DEV_SERVICES_STOP_MS = 20_000;

/** The variables `agentrun-dev-services start` printed (`export NAME=value ...` lines), DEV_SERVICES_ENV's alone, each a
 *  value with no space, quote or shell character. */
export function devServicesEnv(printed: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of printed.split("\n")) {
    for (const pair of line.replace(/^\s*export\s+/, "").trim().split(/\s+/)) {
      const at = pair.indexOf("=");
      const name = pair.slice(0, at);
      const value = pair.slice(at + 1);
      if (at > 0 && DEV_SERVICES_ENV.includes(name) && /^[A-Za-z0-9@:/._-]{1,512}$/.test(value)) env[name] = value;
    }
  }
  return env;
}

/** The dev box image's PostgreSQL and Valkey, started once a sandbox is made, where its image has `agentrun-dev-services`:
 *  as a process of their own that leaves them running to the sandbox's end (orphans "keep"), never inside a model's
 *  command, whose end ends what it started (computer test/docker/dev-services-lasting.docker.test.mjs). Their variables
 *  (devServicesEnv), or none where the image has no helper, its start fails or takes past DEV_SERVICES_MS (the helper then
 *  killed and the services stopped), or the computer leaves a call of it unanswered past the start's one deadline: told in
 *  the log, never the session's failure. */
export async function devServices(client: ComputerClient, signal: AbortSignal, log?: (line: string) => void, times: { readonly waitMs?: number; readonly deadlineMs?: number } = {}): Promise<Record<string, string>> {
  const waitMs = times.waitMs ?? DEV_SERVICES_MS;
  // One deadline over every call of the start (the stat, the start, its wait, its output, the env read): a computer that
  // holds a call open without answering costs the box this long at most, then it goes on without the services.
  const bound = { signal: AbortSignal.any([signal, AbortSignal.timeout(times.deadlineMs ?? waitMs + DEV_SERVICES_GRACE_MS)]) };
  try {
    // An image without the helper: a stat refused, and nothing started.
    if (!(await call(client, "files.stat", { path: DEV_SERVICES_HELPER }, bound).then(() => true, () => false))) return {};
    const started = await call<{ id: string }>(client, "process.start", { argv: [DEV_SERVICES_HELPER, "start"], cwd: BOX_CWD, orphans: "keep" }, bound);
    const waited = await call<{ running: boolean; exitCode?: number | null }>(client, "process.wait", { id: started.id, timeoutMs: waitMs }, bound);
    if (waited.running) {
      // A helper still running at its bound (hung): ended, none of its variables given, and a server it had started already
      // stopped (its stop, bounded, best effort): a start killed so never runs its own rollback.
      await call(client, "process.signal", { id: started.id, signal: "KILL" }, bound).catch(() => undefined);
      const stopping = { signal: AbortSignal.any([signal, AbortSignal.timeout(DEV_SERVICES_STOP_MS + DEV_SERVICES_GRACE_MS)]) };
      await call(client, "exec.run", { argv: [DEV_SERVICES_HELPER, "stop"], cwd: BOX_CWD, env: { AGENTRUN_DEV_STOP_SECONDS: String(Math.floor(DEV_SERVICES_STOP_MS / 2_000)) }, timeoutMs: DEV_SERVICES_STOP_MS }, stopping).catch(() => undefined);
      log?.("codex-attach: the box's PostgreSQL and Redis did not start in time: stopped");
      return {};
    }
    const read = await call<{ data: string }>(client, "process.read", { id: started.id, stream: "stdout", offset: 0 }, bound);
    // A name the box's environment already has (an image built from the dev one that sets its own DATABASE_URL) is the
    // image's: never given over it.
    const box = await call<{ exitCode: number | null; stdout: string }>(client, "exec.run", { argv: ["env", "-0"], timeoutMs: IMAGE_ENV_READ_MS }, bound).catch(() => undefined);
    const has = new Set(box?.exitCode === 0 ? unb64(box.stdout).split("\0").map((kv) => kv.slice(0, kv.indexOf("="))).filter(Boolean) : []);
    const env = waited.exitCode !== 0 ? {} : Object.fromEntries(Object.entries(devServicesEnv(unb64(read.data))).filter(([name]) => !has.has(name)));
    log?.(Object.keys(env).length ? `codex-attach: the box's PostgreSQL and Redis are up (${Object.keys(env).join(", ")})` : "codex-attach: the box's PostgreSQL and Redis did not start");
    return env;
  } catch (e) {
    log?.(`codex-attach: the box's PostgreSQL and Redis did not start: ${(e as Error).message.slice(0, 200)}`);
    return {};
  }
}

/** The session's sandbox: one at a time, made on the first need and shared by every need until it is let go, once nothing
 *  has worked on the session's clock for `idleMs`: never while a command or a model turn runs. Each user names what it does when the
 *  sandbox goes (its exec-server went with it). A make that fails is the need's to hear; the next need makes one again.
 *  A need that comes while the last sandbox is being let go waits for that release before a new one is made: both would
 *  be the claim's, at its one epoch, and a create finding the folder held by a computer of its own epoch is refused. */
export type SharedBox<H = Held> = {
  get(gone: () => void): Promise<H>;
  /** Lets the sandbox go. `only`: only while that one is the current one (a loss found on one already let go drops
   *  nothing). With "idle", keep it while other work is using it. */
  drop(why: string, only?: H, when?: "idle"): Promise<void>;
};

export function sharedBox<H = Held>(make: () => Promise<H & { release(): Promise<void> }>, idleMs: number, clock: ActivityClock, log?: (line: string) => void): SharedBox<H> {
  let current: Promise<H & { release(): Promise<void> }> | undefined;
  // The current one once it is made.
  let settled: H | undefined;
  // The last sandbox's release while it runs: the next make waits for it, whatever it answers.
  let releasing: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  const users = new Set<() => void>();
  const arm = () => {
    clearTimeout(timer);
    timer = undefined;
    if (clock.busy() || !current) return;
    timer = setTimeout(() => void box.drop(`nothing worked for ${Math.round(idleMs / 1000)} s`), idleMs);
    timer.unref?.();
  };
  clock.onWork((working) => {
    if (!working) return arm();
    clearTimeout(timer);
    timer = undefined;
  });
  const box: SharedBox<H> = {
    get(gone) {
      if (!current) {
        const before = releasing;
        const making = before ? before.then(make) : make();
        current = making;
        making.then((made) => {
          if (current === making) settled = made;
          arm();
        }, () => {
          if (current === making) current = undefined;
        });
      }
      users.add(gone);
      return current;
    },
    async drop(why, only, when) {
      // Like get, check and change the slot synchronously. Even a user calling get from gone must see the release.
      if ((only !== undefined && settled !== only) || (when === "idle" && clock.busy())) return;
      settled = undefined;
      clearTimeout(timer);
      timer = undefined;
      const was = current;
      current = undefined;
      const release = was?.then(async (made) => {
        log?.(`the sandbox goes (${why})`);
        await made.release().catch((error: unknown) => log?.(`the sandbox's release failed: ${(error as Error)?.message ?? String(error)}`));
      }, () => undefined);
      if (release) releasing = release;
      const previous = [...users];
      users.clear();
      for (const gone of previous) gone();
      if (!release) return;
      await release;
      if (releasing === release) releasing = undefined;
    },
  };
  return box;
}

/** A JSON-RPC frame's method and id, as far as it has them. */
function rpc(frame: string): { method?: unknown; id?: unknown; params?: unknown } {
  try {
    const parsed = JSON.parse(frame) as unknown;
    return parsed !== null && typeof parsed === "object" ? (parsed as { method?: unknown; id?: unknown; params?: unknown }) : {};
  } catch {
    return {};
  }
}

/** One environment connection of Codex's = one exec-server in the session's sandbox, its stdio relayed line by line to
 *  WebSocket frames (both sides speak newline-delimited JSON-RPC). The sandbox is busy while a request of Codex's waits
 *  for its answer. The process is killed when the connection ends, and the connection closed when the sandbox goes.
 *  A connection that opens by resuming an exec-server session (Codex's reconnect right after the sandbox went) is closed
 *  at once, no sandbox made: that session went with the sandbox, and Codex connects anew when it next runs a command.
 *  A command that uses `agentrun-secret` is granted or refused on its way, each command not refused gets the run's
 *  operator GitHub token in its environment where the run has one (`github`), and what each command prints is cut of the
 *  pane's keys and every token handed on its way back (codex-secrets.ts codexRelay). */
export function bridgeConnection(ws: WebSocket, box: SharedBox, live: Set<() => Promise<void>>, opts: { readonly underClaim: PaneCommon["claim"]["underClaim"]; readonly log?: (line: string) => void; readonly clock: ActivityClock; readonly secrets?: PaneSecrets; readonly github?: PaneGithub }): void {
  const { log } = opts;
  const relay = codexRelay(opts.secrets, GRANT_MS, opts.github);
  // Codex's frames go on in the order they came, each after the one before: a command's keys are read on its way.
  let inbound = Promise.resolve();
  let client: ComputerClient | undefined;
  let id: string | undefined;
  const stopped = new AbortController();
  let started = false;
  // The frames not yet written: those before the process's start, and those that came while a write was on its way.
  const queued: string[] = [];
  let writing = false;
  // The image's declared names a model command is also given (boxImageNames), read before exec-server starts.
  let imageNames: readonly string[] = [];
  // Codex's requests still unanswered, by id.
  const waiting = new Set<string>();
  const asked = (frame: string) => {
    const m = rpc(frame);
    if (typeof m.method !== "string" || m.id === undefined) return;
    if (waiting.size === 0) opts.clock.work.start();
    waiting.add(JSON.stringify(m.id));
  };
  const answered = (frame: string) => {
    const m = rpc(frame);
    if (m.method !== undefined || m.id === undefined || !waiting.delete(JSON.stringify(m.id)) || waiting.size > 0) return;
    opts.clock.work.end(Date.now());
  };
  const end = async (why: string) => {
    if (stopped.signal.aborted) return;
    stopped.abort();
    live.delete(stop);
    if (waiting.size > 0) {
      waiting.clear();
      opts.clock.work.end(Date.now());
    }
    if (started) log?.(`codex-attach: the sandbox's exec-server ${id ?? "-"} ends (${why})`);
    // exec-server ignores TERM in some sandboxes: KILL, at once (its state is Codex's to rebuild on a new connection).
    if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.close();
    if (id && client) await call(client, "process.signal", { id, signal: "KILL" }).catch(() => undefined);
  };
  const stop = () => end("session stopped");
  live.add(stop);
  // A close or a lost sandbox can arrive while waiting for the row. Never dispatch after it.
  const guarded = <T>(operation: () => Promise<T>) => opts.underClaim(async () => {
    stopped.signal.throwIfAborted();
    return operation();
  });
  // One write at a time, in order, each with every frame queued since the last: a write is a round trip to the sandbox
  // (over E2B an HTTP request to envd), so the requests app-server sends at once go together rather than one round trip
  // each.
  const flush = async () => {
    if (writing || !id || !client) return;
    writing = true;
    try {
      while (queued.length && !stopped.signal.aborted) {
        const data = queued.splice(0).map((frame) => withImageNames(frame, imageNames)).map((frame) => (frame.endsWith("\n") ? frame : `${frame}\n`)).join("");
        const target = client;
        const encoded = b64(data);
        await guarded(async () => {
          await call(target, "process.write", { id, data: encoded }, { signal: stopped.signal });
        });
      }
    } catch (e) {
      await end(`write: ${(e as Error).message}`);
    } finally {
      writing = false;
    }
  };
  const begin = async () => {
    try {
      const made = await box.get(() => void end("the sandbox went"));
      // Once sent, keep the start pending even after a close or store deadline. Aborting
      // DaemonClient would discard the reply and the only ID with which to stop the process.
      client = made.client;
      await guarded(async () => {
        imageNames = [...(await boxImageNames(made.client, stopped.signal, log)), ...Object.keys(made.env ?? {})];
      });
      await guarded(async () => {
        // The box's own variables (boxEnv) in exec-server's environment, which each model command's is cut from: their
        // names are added to the command's list (imageNames).
        const env = made.env && Object.keys(made.env).length ? { env: made.env } : {};
        const proc = await call<{ id: string }>(made.client, "process.start", { argv: [made.codex, "exec-server", "--listen", "stdio"], cwd: BOX_CWD, stdin: true, ...env });
        if (stopped.signal.aborted) {
          await call(made.client, "process.signal", { id: proc.id, signal: "KILL" }).catch(() => undefined);
          return;
        }
        id = proc.id;
      });
      if (stopped.signal.aborted) return;
      log?.(`codex-attach: the sandbox's exec-server ${id} started`);
      void flush();
      type Reply = { data: string; nextOffset: number; exited: boolean };
      let offset = 0;
      let pending = "";
      while (!stopped.signal.aborted) {
        // Dispatch and delivery each hold the row. Waiting for stdout holds no database lock.
        const { reading } = await guarded(async () => {
          const reading = call<Reply>(made.client, "process.read", { id, stream: "stdout", offset, waitMs: 25_000 }, { signal: stopped.signal });
          // The computer may answer before the transaction settles, or the transaction may fail.
          reading.catch(() => undefined);
          return { reading };
        });
        const r = await reading;
        if (stopped.signal.aborted) return;
        await guarded(async () => {
          offset = r.nextOffset;
          if (!r.data) return;
          pending += unb64(r.data);
          let at: number;
          while ((at = pending.indexOf("\n")) >= 0) {
            const line = pending.slice(0, at).replace(/\r$/, "");
            pending = pending.slice(at + 1);
            if (!line.trim()) continue;
            answered(line);
            if (ws.readyState === ws.OPEN) ws.send(relay.outbound(line));
          }
        });
        if (r.exited) return void (await end("exec-server exited"));
      }
    } catch (e) {
      await end((e as Error).message);
    }
  };
  ws.on("message", (data) => {
    if (stopped.signal.aborted) return;
    const frame = data.toString();
    if (!started) {
      const m = rpc(frame);
      const resuming = m.method === "initialize" && ((m.params as { resumeSessionId?: unknown } | undefined)?.resumeSessionId ?? null) !== null;
      if (resuming) return void end("a resume of an exec-server that went with its sandbox");
      started = true;
      // The first frame can arrive long after the upgrade. Check again before the sandbox or relay sees it.
      inbound = guarded(async () => { void begin(); }).catch(() => end("the claim ended or could not be checked"));
    }
    asked(frame);
    inbound = inbound.then(async () => {
      if (stopped.signal.aborted) return;
      queued.push(await relay.inbound(frame));
      void flush();
    });
  });
  ws.on("error", () => void end("connection error"));
  ws.on("close", () => void end("connection closed"));
}

/** A model's own id, as Codex knows it: a gateway's `provider/model` route id without its provider. */
const bareModel = (model: string) => model.slice(model.lastIndexOf("/") + 1);

/** Codex 0.172's features that would run, install or reach something where app-server runs (the runner), each off in the
 *  session's config. A TUI may turn a feature off for a thread, never on (codex-front-methods.ts). */
export const RUNNER_FEATURES_OFF: readonly string[] = ["hooks", "plugins", "remote_plugin", "plugin_sharing", "tool_suggest", "apps", "browser_use", "browser_use_external", "browser_use_full_cdp_access", "in_app_browser", "computer_use", "in_app_local_automation", "daemon_auto_start", "skill_mcp_dependency_install", "workspace_dependencies"];

/** The variable app-server reads the model proxy's key from (the provider's `env_key`). */
export const PANE_MODEL_KEY_ENV = "AGENTRUN_SESSION_MODEL_KEY";

/** The names a pane model command's environment is cut to (its policy's include_only), as exact strings: Codex's 11 core
 *  names (codex-rs protocol/src/shell_environment.rs, UNIX_CORE_ENV_VARS) and the 7 proxy variables computerd gives every
 *  program on a box whose way out is its egress relay. The box's image's own declared names are added per box
 *  (boxImageNames). The pane alone uses the list: the headless harness's Codex runs no command, and its policy is core
 *  with no include_only. */
export const PANE_COMMAND_ENV: readonly string[] = Object.freeze([
  "PATH", "SHELL", "TMPDIR", "TEMP", "TMP", "HOME", "LANG", "LC_ALL", "LC_CTYPE", "LOGNAME", "USER",
  // computerd's egress relay variables: packages/computer daemon/internal/egress/relay.go:31-37 (Env). Keep in step.
  // Codex matches an include_only entry case-insensitively, so dropping one name drops both its cases.
  "HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "NO_PROXY", "no_proxy", "NODE_USE_ENV_PROXY",
]);

/** A plain environment variable name: Codex reads an include_only entry as a pattern, so a name with a glob character
 *  (`*`, `?`, `[`) would let names through the list does not hold. */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The most bytes of the image's env file read: the image spec's bound (64 variables of up to 4096 characters), with
 *  room for their names. */
export const IMAGE_ENV_MAX_BYTES = 320 * 1024;

/** Why imageEnvNames drops a name: not a plain variable name; a name an exclude pattern or the session's key name
 *  matches; the box holds another value under it; the box holds another case of it the image does not declare with the
 *  box's value. */
export const DROP_REASONS = Object.freeze(["not-a-plain-name", "excluded", "box-value-differs", "other-case-in-box"] as const);
type DropReason = (typeof DROP_REASONS)[number];

/** The names of the image's declared env (`declared`: image.env, one NAME=value a line, as computerd reads it) a model
 *  command is also given. A name is taken only when it is a plain variable name, no exclude pattern or session key name
 *  matches it, and the box's own environment (`box`) holds the value the image declares: a name the platform sets over
 *  the image's (computerd lays HOME, USER, LOGNAME and the proxy variables after it) keeps the platform's value, which is
 *  not the image's to pass on. Codex matches an include_only entry case-insensitively, so a name is dropped too when the
 *  box holds another case of it that the image does not declare with the box's value. Each name dropped is told to
 *  `drop` with one of DROP_REASONS, never with its value.
 *
 *  image.env is written by the image's build as root (image-spec.ts imageEnvStep, under `USER root`), but that does not
 *  keep a model command from rewriting it: the box's user may have passwordless sudo (boxd's exec user does: computer
 *  boxd.ts). A rewrite counts from the next exec-server start, so the name check and the value checks are what hold the
 *  line: a rewritten name still has to be a plain name, not a credential's, and hold in the box's env, in each of its
 *  cases, the value the file says. */
export function imageEnvNames(declared: string, box: Readonly<Record<string, string>>, drop: (name: string, why: DropReason) => void = () => {}): string[] {
  const names: string[] = [];
  const lines = new Set(declared.split("\n"));
  for (const line of declared.split("\n")) {
    const at = line.indexOf("=");
    if (at <= 0) continue;
    const name = line.slice(0, at);
    if (!ENV_NAME.test(name)) drop(name, "not-a-plain-name");
    else if (excludedName(name) || name.toUpperCase() === PANE_MODEL_KEY_ENV) drop(name, "excluded");
    else if (box[name] !== line.slice(at + 1)) drop(name, "box-value-differs");
    else if (Object.keys(box).some((other) => other !== name && other.toUpperCase() === name.toUpperCase() && !lines.has(`${other}=${box[other]}`))) drop(name, "other-case-in-box");
    else if (!names.includes(name)) names.push(name);
  }
  return names;
}

/** How long the image's names may take to read, both calls together: inside the store's 3 s bound on the bridge's
 *  transaction (withBridgeClaim), which the read runs under, so a daemon that never answers is let go here and the claim
 *  with it. */
export const IMAGE_ENV_READ_MS = 2_000;

/** The image's names for a box's model commands (imageEnvNames), read once when its exec-server starts: the image's env
 *  file (one bounded read) and the box's own environment (`env -0`, which computerd starts with the same list it starts
 *  exec-server with), both given up at the session's stop (`stop`) or IMAGE_ENV_READ_MS. Unreadable, too long, absent
 *  or not answered in time: none, so a model command gets PANE_COMMAND_ENV alone, told in the log. The names dropped are
 *  logged as a count for each reason, never by name: the box's user can write image.env, so a name is text a command
 *  chose, and could be a value it was given. No value is logged either. */
async function boxImageNames(client: ComputerClient, stop: AbortSignal, log?: (line: string) => void): Promise<string[]> {
  const none = (why: string) => (log?.(`codex-attach: model commands get none of the image's env: ${why}`), []);
  const options = { signal: AbortSignal.any([stop, AbortSignal.timeout(IMAGE_ENV_READ_MS)]) };
  let declared: string;
  try {
    const read = await call<{ data: string; eof: boolean; size: number }>(client, "files.read", { path: IMAGE_ENV_FILE, length: IMAGE_ENV_MAX_BYTES }, options);
    if (!read.eof || read.size > IMAGE_ENV_MAX_BYTES) return none(`${IMAGE_ENV_FILE} is longer than ${IMAGE_ENV_MAX_BYTES} bytes`);
    declared = unb64(read.data);
  } catch (e) {
    return none(`${IMAGE_ENV_FILE} could not be read (${(e as Error).message.slice(0, 200)})`);
  }
  if (!declared.includes("=")) return [];
  const ran = await call<{ exitCode: number | null; stdout: string; truncated: boolean }>(client, "exec.run", { argv: ["env", "-0"], timeoutMs: IMAGE_ENV_READ_MS }, options).catch(() => undefined);
  if (!ran || ran.exitCode !== 0 || ran.truncated) return none("the box's environment could not be read");
  const box: Record<string, string> = {};
  for (const kv of unb64(ran.stdout).split("\0")) if (kv.indexOf("=") > 0) box[kv.slice(0, kv.indexOf("="))] = kv.slice(kv.indexOf("=") + 1);
  const dropped = new Map<DropReason, number>();
  const names = imageEnvNames(declared, box, (_name, why) => dropped.set(why, (dropped.get(why) ?? 0) + 1));
  const count = [...dropped.values()].reduce((sum, n) => sum + n, 0);
  if (count) log?.(`codex-attach: dropped ${count} image env name${count === 1 ? "" : "s"}: ${DROP_REASONS.filter((why) => dropped.has(why)).map((why) => `${dropped.get(why)} ${why}`).join(", ")}`);
  return names;
}

/** A process/start frame whose policy cuts a command's environment to a list (include_only), with `names` added to the
 *  list. Any other frame, or a policy with no list, as it came. */
export function withImageNames(frame: string, names: readonly string[]): string {
  if (names.length === 0 || !frame.includes('"process/start"')) return frame;
  const message = rpc(frame);
  const policy = (message.params as { envPolicy?: { includeOnly?: unknown } } | undefined)?.envPolicy;
  if (message.method !== "process/start" || !Array.isArray(policy?.includeOnly) || policy.includeOnly.length === 0) return frame;
  const list = policy.includeOnly as unknown[];
  return JSON.stringify({ ...message, params: { ...(message.params as object), envPolicy: { ...policy, includeOnly: [...list, ...names.filter((name) => !list.includes(name))] } } });
}

/** The `exclude` of the session's shell_environment_policy: the headless harness's patterns (run-adapters-codex
 *  config.ts), then each of the session's own credential names they miss (`names`: the model proxy's key, the pane MCP
 *  server's token), by name. */
export function paneShellExclude(names: readonly string[]): string[] {
  return [...new Set([...SHELL_ENVIRONMENT_POLICY.exclude, ...names.filter((name) => !excludedName(name))])];
}

/** What every thread of a session is told of its box, after the agent's own words: Codex gives a shell call the time
 *  limit the model names, and work in a fresh box takes minutes; and where the box's PostgreSQL and Redis are. */
export const BOX_NOTES = "Commands in this box can take minutes: give clones, installs, builds and test runs a timeout_ms of at least 600000, or run them in the background and poll. Where the box runs PostgreSQL and Redis, DATABASE_URL and REDIS_URL (and PGHOST, PGPORT and PGUSER) say where: point a repository's test settings at them.";

/** The session's config.toml: the run's model and effort, the run's model proxy as its one provider (its key in
 *  `keyEnv`), and the box as its sandbox and trusted folder. `openEgress`: the run's computer has open egress, so nothing
 *  in the box's folder, which callers who may not drive the pane can write (the workspace disk's file routes), is read
 *  as instructions or settings: no project doc (AGENTS.md, AGENTS.override.md, a nested one, a fallback name) and the
 *  folder untrusted, so no project config (.codex/config.toml) loads either, as Claude Code's, pi's and agy's panes read
 *  none. */
export function sessionConfig(opts: { readonly model: string; readonly effort?: string; readonly proxyUrl: string; readonly keyEnv: string; readonly instructions?: string; readonly openEgress?: boolean; readonly subagents?: SubagentPolicy; readonly mcp?: { readonly name: string; readonly url: string; readonly tokenEnv: string; readonly toolTimeoutSec?: number; readonly servers?: readonly { readonly name: string; readonly url: string }[] } }): string {
  return [
    // The model's own id, as Codex knows it (its family, its name on screen): a gateway's `provider/model` route id
    // stays the proxy's, which sets each request's model to it.
    `model = ${toml(bareModel(opts.model))}`,
    ...(opts.effort ? [`model_reasoning_effort = ${toml(opts.effort)}`] : []),
    'model_provider = "agentrun"',
    // The box is the sandbox: Codex's own would only fight it, and no command runs here.
    'approval_policy = "never"',
    'sandbox_mode = "danger-full-access"',
    'web_search = "disabled"',
    "check_for_update_on_startup = false",
    ...(opts.openEgress ? ["project_doc_max_bytes = 0", "project_doc_fallback_filenames = []"] : []),
    // app-server runs on the runner: nothing of it may run a program there. No notify command (the front refuses a
    // TUI's), and no feature that runs or installs one where it runs: hooks, plugins, apps, a browser or the computer, a
    // daemon, dependency installs.
    "notify = []",
    `developer_instructions = ${toml(opts.instructions ? `${opts.instructions}\n\n${BOX_NOTES}` : BOX_NOTES)}`,
    "",
    "[features]",
    ...RUNNER_FEATURES_OFF.map((feature) => `${feature} = false`),
    "",
    "[analytics]",
    "enabled = false",
    "",
    // The environment of each command the model runs: a list of names (include_only: PANE_COMMAND_ENV, and the image's
    // declared names the relay adds per box), less every name the headless harness's patterns and the model proxy's key
    // exclude, a second guard. app-server holds that key and the pane MCP server's token in its own environment, where
    // its provider (env_key) and MCP client (bearer_token_env_var) read them; Codex builds a command's environment from
    // that one by this policy, and exec-server applies it again to the box's (computerd's own list), so neither reaches a
    // command. The variables Codex adds and the keys a command is granted (codex-secrets.ts) are set over it.
    "[shell_environment_policy]",
    // inherit = "all" here means: start from the exec-server's environment, then cut it to include_only.
    'inherit = "all"',
    `include_only = [${PANE_COMMAND_ENV.map(toml).join(", ")}]`,
    `exclude = [${paneShellExclude([opts.keyEnv, ...(opts.mcp ? [opts.mcp.tokenEnv] : [])]).map(toml).join(", ")}]`,
    "",
    // Sub-agents, as the run's setting says (subagents-setting.ts). On: every thread is this app-server's, on the run's one
    // model proxy (booked on its ledger, under its cap) and the box's one exec-server (environments.toml has no local
    // environment), and its rollout is a file under sessions/ the pane mirrors whole; the policy keeps the collaboration
    // tools (attachPolicy's `collaboration`). max_depth bounds a V1 model's tree; Codex 0.172 ignores it for a V2 model
    // (its doctor says so, and a V2 model is told its sub-agents may spawn their own), whose bound is the thread cap:
    // max_concurrent_threads_per_session is the most sub-agents at once, the root not counted (0.172 tells a V2 model
    // N + 1 slots "including you"). Off, or no setting: none, and the policy offers none of the tools, as the headless
    // harness's config (run-adapters-codex config.ts) sets it; Codex then tells no V2 model (luna, sol) it can spawn any.
    "[agents]",
    ...(opts.subagents?.enabled
      ? ["enabled = true", `max_depth = ${opts.subagents.maxDepth}`, `max_concurrent_threads_per_session = ${opts.subagents.maxThreads}`]
      : ["enabled = false", "max_depth = 0"]),
    "",
    "[model_providers.agentrun]",
    'name = "AgentRun model proxy"',
    `base_url = ${toml(`${opts.proxyUrl}/v1`)}`,
    `env_key = ${toml(opts.keyEnv)}`,
    'wire_api = "responses"',
    "supports_websockets = false",
    "",
    `[projects.${toml(BOX_CWD)}]`,
    // A trusted folder's .codex/config.toml loads over this file (its project_doc_max_bytes among its keys): an open
    // pane's folder is untrusted, which loads none, and leaves the approval and sandbox set above as they are.
    `trust_level = ${opts.openEgress ? '"untrusted"' : '"trusted"'}`,
    "",
    // Streamable HTTP, its bearer token read from the environment app-server is started with (bearer_token_env_var).
    // The agent's own servers the pane serves, each under its name, on the same token.
    ...(opts.mcp
      ? [opts.mcp, ...(opts.mcp.servers ?? [])].flatMap((server) => [`[mcp_servers.${toml(server.name)}]`, `url = ${toml(server.url)}`, `bearer_token_env_var = ${toml(opts.mcp!.tokenEnv)}`, "startup_timeout_sec = 30", `tool_timeout_sec = ${opts.mcp!.toolTimeoutSec ?? 600}`, ""])
      : []),
  ].join("\n");
}

/** The function and custom tools a Responses request offers, by name, its built-in families' (a namespace's) among them:
 *  the session's own tools are Codex's built-ins, every one run in the box, so each it offers is admitted. */
export function offeredToolNames(body: unknown): string[] {
  const names: string[] = [];
  const walk = (tools: unknown) => {
    if (!Array.isArray(tools)) return;
    for (const tool of tools) {
      if (typeof tool !== "object" || tool === null) continue;
      const t = tool as { type?: unknown; name?: unknown; tools?: unknown };
      if (t.type === "namespace") walk(t.tools);
      else if ((t.type === "function" || t.type === "custom") && typeof t.name === "string") names.push(t.name);
    }
  };
  walk((body as { tools?: unknown } | null)?.tools);
  return names;
}

/** What the TUI's Codex sends that its harness's never does, dropped before Codex's policy reads the body: `service_tier`
 *  (an interactive client's choice of a provider's tier, which prices a request apart from the run's price: the request
 *  goes at the default tier its price is for). */
const CLIENT_DROPPED = ["service_tier"];

/** The pane's own policy for the tools a request offers: Codex's, keeping the collaboration tools of a code-mode request
 *  only when the session's sub-agents are on (codexPolicy's `collaboration`). */
export function codexPanePolicy(codexPolicy: typeof CodexPolicy, model: { readonly model: string; readonly plan?: boolean }, subagents?: SubagentPolicy): (tools: readonly string[]) => ProviderPolicy {
  const collaboration = subagents?.enabled === true;
  return (tools) => codexPolicy({ model: model.model, tools: [...tools], ...(model.plan ? { plan: true } : {}), ...(collaboration ? { collaboration } : {}) });
}

/** The words a request refused for its sub-agent's depth starts with: what the pane shows for that sub-agent's turn. */
export const SUBAGENT_DEPTH_REFUSED = "sub-agent depth limit reached";

/** A session's sub-agent tree as Codex's requests say it (0.172: `thread-id` names the thread that sends one, a spawned
 *  thread's also names its parent, `x-codex-parent-thread-id`, and every sub-agent's carries `x-openai-subagent`), each
 *  thread's depth and root kept from its first request, a root thread's depth 0 and its root itself. A request of a thread deeper than `maxDepth` is refused
 *  before it is sent, so no turn of a sub-agent past the setting's depth runs, whatever Codex lets a model spawn (a V2
 *  model's spawns ignore Codex's own max_depth). A sub-agent whose parent this session never saw, or that names no
 *  thread, counts as too deep: the check fails closed. One exception: a review (`x-openai-subagent: review`, /review and
 *  `codex review`) whose parent this session never saw. A review is often a fresh pane's first action, or the first
 *  after a runner restart, before its root thread has sent anything. It is placed at `maxDepth`, so it runs but
 *  anything it spawns is refused. Its root, when it speaks later, is a root as any other. */
export function subagentDepthGuard(maxDepth: number): { admit(context: ProxyRequestContext | undefined): { readonly depth: number; readonly root?: string } } {
  const depths = new Map<string, number>();
  const roots = new Map<string, string>();
  const one = (context: ProxyRequestContext | undefined, name: string) => {
    const value = context?.headers?.[name];
    return typeof value === "string" && value !== "" ? value : undefined;
  };
  return {
    admit(context) {
      const thread = one(context, "thread-id");
      const parent = one(context, "x-codex-parent-thread-id");
      const kind = one(context, "x-openai-subagent");
      const known = thread === undefined ? undefined : depths.get(thread);
      const above = parent === undefined ? undefined : depths.get(parent);
      const depth = known ?? (parent !== undefined ? (above !== undefined ? above + 1 : kind === "review" ? maxDepth : Infinity) : kind !== undefined ? Infinity : 0);
      if (thread !== undefined && known === undefined) {
        depths.set(thread, depth);
        const root = depth === 0 ? thread : parent === undefined ? undefined : roots.get(parent);
        if (root !== undefined) roots.set(thread, root);
      }
      if (depth > maxDepth) {
        throw new ProxyRefusal(403, Number.isFinite(depth)
          ? `${SUBAGENT_DEPTH_REFUSED}: this sub-agent is at depth ${depth}, and this run's sub-agents go ${maxDepth} deep at most`
          : `${SUBAGENT_DEPTH_REFUSED}: this sub-agent's parent thread is not one this session started, so its depth is not known`);
      }
      const root = thread === undefined ? undefined : roots.get(thread);
      return { depth, ...(root !== undefined ? { root } : {}) };
    },
  };
}

/** `policy`, each request's thread first admitted by `depth` (subagentDepthGuard), and a sub-agent's request sent at the
 *  run's effort (`effort`, else its own root thread's as that root last sent it): a spawn's reasoning_effort override never
 *  reaches the provider, as its model override never does (codexPolicy sets the session's model). A review with neither
 *  effort known (a fresh pane's first /review) keeps its own. The host's own side request (ProxyRequestContext.host) is
 *  no thread's. */
function depthChecked(policy: ProviderPolicy, depth: ReturnType<typeof subagentDepthGuard>, effort: string | undefined, rootEfforts: Map<string, string>): ProviderPolicy {
  return {
    ...policy,
    apply: (body, route, context) => {
      if (context?.host !== undefined || body === null || typeof body !== "object" || Array.isArray(body)) return policy.apply(body, route, context);
      const sent = body as Record<string, unknown>;
      const reasoning = sent.reasoning !== null && typeof sent.reasoning === "object" && !Array.isArray(sent.reasoning) ? (sent.reasoning as Record<string, unknown>) : undefined;
      const { depth: at, root } = depth.admit(context);
      if (at === 0) {
        if (root !== undefined && typeof reasoning?.effort === "string") rootEfforts.set(root, reasoning.effort);
        return policy.apply(body, route, context);
      }
      const runs = effort ?? (root === undefined ? undefined : rootEfforts.get(root));
      if (runs === undefined && (reasoning === undefined || context?.headers?.["x-openai-subagent"] === "review")) return policy.apply(body, route, context);
      const { effort: _asked, ...rest } = reasoning ?? {};
      return policy.apply({ ...sent, reasoning: runs === undefined ? rest : { ...rest, effort: runs } }, route, context);
    },
  };
}

/** What a session's options make of its Codex: the policy maker its proxy admits each request's tools by (the caller's,
 *  else codexPanePolicy), and its config.toml once the proxy is up (sessionConfig). The session's sub-agents setting
 *  reaches both here. */
export function codexPaneSetup(opts: Pick<CodexAttachOptions, "model" | "effort" | "instructions" | "openEgress" | "mcp" | "subagents" | "policy">, codexPolicy: typeof CodexPolicy): { readonly policy: (tools: readonly string[]) => ProviderPolicy; config(proxyUrl: string, keyEnv: string): string } {
  // With sub-agents on, one tree for the session: every request's thread is checked against the setting's depth.
  const depth = opts.subagents?.enabled ? subagentDepthGuard(opts.subagents.maxDepth) : undefined;
  // Each root thread's effort as it last sent it, by the root's thread id: the TUI may run two roots at two efforts.
  const rootEfforts = new Map<string, string>();
  const own = codexPanePolicy(codexPolicy, opts.model, opts.subagents);
  return {
    policy: opts.policy ?? (depth ? (tools) => depthChecked(own(tools), depth, opts.effort, rootEfforts) : own),
    config: (proxyUrl, keyEnv) => sessionConfig({ model: opts.model.model, ...(opts.effort ? { effort: opts.effort } : {}), proxyUrl, keyEnv, ...(opts.instructions ? { instructions: opts.instructions } : {}), ...(opts.openEgress ? { openEgress: true } : {}), ...(opts.mcp ? { mcp: opts.mcp } : {}), ...(opts.subagents ? { subagents: opts.subagents } : {}) }),
  };
}

/** Codex's policy (the codex harness's), admitting the tools each request offers: one policy for the session's fixed
 *  parts, one per request for its tools. The client's own fields (CLIENT_DROPPED) are dropped first. */
export function attachPolicy(make: (tools: readonly string[]) => ProviderPolicy, refused?: (fields: string[], error: unknown) => void): ProviderPolicy {
  const base = make([]);
  return {
    ...base,
    apply: (body, route, context) => {
      // A refusal is told the body's field names (never their values): what the TUI's Codex sent that the policy keeps out.
      const told = (error: unknown) => {
        refused?.(body !== null && typeof body === "object" ? Object.keys(body).sort() : [], error);
        throw error;
      };
      try {
        const sent = body !== null && typeof body === "object" && !Array.isArray(body) ? Object.fromEntries(Object.entries(body).filter(([key]) => !CLIENT_DROPPED.includes(key))) : body;
        const out = make(offeredToolNames(sent)).apply(sent, route, context);
        return out instanceof Promise ? out.catch(told) : out;
      } catch (error) {
        return told(error);
      }
    },
  };
}

/** Starts the pane's Codex session: the bridge, the run's model proxy, app-server behind its token over `home`, the front,
 *  then the hand-over. No sandbox is made until the session needs one. A failure at any step leaves nothing running and
 *  throws. */
/** How long a stopped app-server has, after the end of its input, before its jail is sent SIGTERM; then SIGKILL. */
const STOP_DRAIN_MS = 5_000;
const STOP_KILL_MS = 3_000;

export async function startCodexAttach(opts: CodexAttachOptions): Promise<CodexAttach> {
  // The app-server alone gets this claim's bridge key, separate from the front, MCP and model keys.
  const bridgeToken = randomBytes(32).toString("base64url");
  const redact = heldRedactor(opts.redact ?? keepText);
  redact.hold([bridgeToken]);
  const { log } = opts;
  const codex = await import("@parcha/agentrun-harness-codex");
  const { startModelProxy } = await import("@parcha/agentrun-kernel/host");
  const version = ATTACH_CODEX_VERSION;
  const stops: (() => Promise<void>)[] = [];
  const lifetime = new AbortController();
  const endingBridge = AbortSignal.any([opts.claim.signal, lifetime.signal]);
  const stopAll = async () => {
    lifetime.abort();
    for (const stop of stops.splice(0).reverse()) await stop().catch(() => undefined);
  };
  let stopped: Promise<void> | undefined;
  let stopping = false;
  let ending: SessionEnd = SESSION_GONE;
  const stopOnce = (end?: SessionEnd) => (stopped ??= (async () => {
    stopping = true;
    if (end) ending = end;
    await stopAll();
    log?.("codex-attach: stopped");
  })());
  try {
    const binary = opts.binary ?? (await runnerCodex(join(homedir(), ".cache", "agentrun", "codex")));
    log?.(`codex-attach: Codex ${version} on the runner at ${binary}`);

    const underClaim = <T>(operation: () => Promise<T>) => opts.claim.underClaim(async () => {
      endingBridge.throwIfAborted();
      return operation();
    });
    // A computer may take minutes to arrive or finish a command. Serialize dispatch and
    // acceptance of the answer with ownership changes, leaving the database free in between.
    const longCall = async <T>(send: (signal: AbortSignal) => Promise<T>, discard?: (value: T) => Promise<void>): Promise<T> => {
      const cancel = new AbortController();
      let pending: Promise<T> | undefined;
      try {
        const { answer } = await underClaim(async () => {
          const answer = send(AbortSignal.any([endingBridge, cancel.signal]));
          pending = answer;
          answer.catch(() => undefined);
          return { answer };
        });
        const value = await answer;
        return await underClaim(async () => value);
      } catch (error) {
        cancel.abort();
        // Keep provisioning and its release in sharedBox's pending promise. Session shutdown
        // must wait for both before the pane settles its computers and releases the workspace.
        if (discard) await pending?.then(discard).catch(() => undefined);
        throw error;
      }
    };

    // The session's sandbox, made when first needed, its Codex found in it, let go on the session's one clock.
    const clock = opts.clock ?? activityClock();
    const box = sharedBox(async () => {
      let self: (Held & { release(): Promise<void> }) | undefined;
      let lost = false;
      const made = await longCall(() => opts.makeBox((words) => {
        lost = true;
        if (self) void box.drop(`it was lost: ${words}`, self);
      }), (unused) => unused.release());
      try {
        if (lost || endingBridge.aborted) throw new Error("the sandbox is no longer held");
        const found = opts.boxBinary ?? (await longCall((signal) => boxCodex(made.client, version, ATTACH_CODEX_INTEGRITY, signal)));
        if (lost || endingBridge.aborted) throw new Error("the sandbox is no longer held");
        log?.(`codex-attach: Codex ${version} in the sandbox at ${found}`);
        const services = await longCall((signal) => devServices(made.client, signal, log));
        if (lost || endingBridge.aborted) throw new Error("the sandbox is no longer held");
        self = { client: made.client, codex: found, env: { ...services, ...gitIdentity(opts.runId) }, release: () => made.release() };
        return self;
      } catch (error) {
        await made.release().catch(() => undefined);
        throw error;
      }
    }, opts.boxIdleMs ?? BOX_IDLE_MS, clock, log && ((line) => log(`codex-attach: ${line}`)));
    stops.push(() => box.drop("the session stopped"));

    // Refuse before the WebSocket opens. Check the key before asking the store about the lease.
    const connections = new Set<() => Promise<void>>();
    const expected = Buffer.from(`Bearer ${bridgeToken}`);
    const bridge = new WebSocketServer({
      host: "127.0.0.1", port: 0,
      verifyClient({ req }, done) {
        const given = Buffer.from(req.headers.authorization ?? "");
        if (given.length !== expected.length || !timingSafeEqual(given, expected)) return done(false, 401);
        let upgraded = false;
        void underClaim(async () => {
          upgraded = true;
          done(true);
        }).catch(() => {
          // Once the upgrade was accepted a failed transaction must close it, never answer twice.
          if (upgraded) req.socket.destroy();
          else done(false, 403);
        });
      },
    });
    await new Promise<void>((resolve, reject) => (bridge.once("listening", resolve), bridge.once("error", reject)));
    // Revoke before waiting for the handover, app-server or model proxy to drain.
    let closing: Promise<void[]> | undefined;
    const revoke = () => {
      closing = Promise.all([...connections].map((end) => end()));
    };
    endingBridge.addEventListener("abort", revoke, { once: true });
    stops.push(async () => {
      endingBridge.removeEventListener("abort", revoke);
      await closing;
      await new Promise<void>((resolve) => bridge.close(() => resolve()));
    });
    endingBridge.throwIfAborted();
    const bridgePort = (bridge.address() as AddressInfo).port;
    bridge.on("connection", (ws) => bridgeConnection(ws, box, connections, { underClaim, ...(log ? { log } : {}), clock, ...(opts.secrets ? { secrets: opts.secrets } : {}), ...(opts.github ? { github: opts.github } : {}) }));

    // The run's model proxy: the pane's booking admits and books each request.
    const proxyKey = randomBytes(32).toString("base64url");
    const setup = codexPaneSetup(opts, codex.codexPolicy);
    const make = setup.policy;
    const proxy = await startModelProxy(
      {
        policy: attachPolicy(make, (fields, error) => log?.(`codex-attach model: refused (${(error as Error).message}); the body's fields: ${fields.join(", ")}`)),
        hooks: opts.hooks,
        model: opts.model.model,
        origin: opts.model.origin,
        credential: async () => (await opts.model.credential()) ?? "",
        ...(opts.model.price ? { price: opts.model.price as never } : {}),
        ...(opts.model.fetch ? { fetch: opts.model.fetch } : {}),
        ...(opts.model.headers ? { headers: opts.model.headers } : {}),
        ...(opts.model.gateway ? { gateway: opts.model.gateway } : {}),
        redact,
        ...(log ? { log: (message: string, detail?: Record<string, unknown>) => log(proxyLogLine("codex-attach model: ", message, detail)) } : {}),
      },
      proxyKey,
    );
    stops.push(() => proxy.close());

    // Codex's home: its config and its environment written fresh at each start (the proxy and the bridge are this
    // claim's), its threads (sessions/) as the caller left them.
    const home = opts.home;
    await mkdir(home, { recursive: true, mode: 0o700 });
    const keyEnv = PANE_MODEL_KEY_ENV;
    await writeFile(join(home, "config.toml"), setup.config(proxy.url, keyEnv), { mode: 0o600 });
    const environmentFile = join(home, "environments.toml");
    if (!opts.paneSlot) stops.push(() => rm(environmentFile, { force: true }));
    await writeFile(
      environmentFile,
      ['default = "box"', "include_local = false", "", "[[environments]]", 'id = "box"', `url = ${toml(`ws://127.0.0.1:${bridgePort}`)}`, `auth_bearer_token = ${toml(bridgeToken)}`, "initialize_timeout_sec = 120", ""].join("\n"),
      { mode: 0o600 },
    );
    await mkdir(opts.dir, { recursive: true, mode: 0o700 });
    const token = randomBytes(32).toString("base64url");
    if (!opts.paneSlot) stops.push(() => rm(opts.dir, { recursive: true, force: true }));

    // app-server on its stdin and stdout, each a pipe of this process's: it inherits nothing of the runner's own stdio,
    // and its environment is the names below alone. In the pane's jail where it holds here (pane-jail.ts paneIsolation,
    // logged as pane_isolation): it reads its own install, writes its home and its working folder (its temp folder in
    // it), and connects to the model proxy, the bridge and the pane's MCP server alone. Only an owner-only server may fall back.
    const bind = opts.live?.bind ?? "127.0.0.1";
    const tmp = join(opts.dir, "tmp");
    await mkdir(tmp, { recursive: true, mode: 0o700 });
    const jail = opts.jail ?? PANE_JAIL;
    const path = opts.path ?? "/usr/bin:/bin";
    const account = await opts.paneSlot?.prepare();
    const probe = { ...(account ? { account } : {}), program: binary, args: ["--version"], cwd: opts.dir, env: { PATH: path }, read: [installOf(binary)] };
    const files = await paneIsolation(jail, probe);
    await checkPaneFiles(files, opts.serverFacts);
    const isolation = await holdNetwork(files, jail, probe);
    // The network probe can take time. Check again before starting app-server.
    await checkPaneFiles(isolation, opts.serverFacts);
    log?.(`codex-attach: ${paneIsolationLine(isolation)}`);
    const app: ChildProcess = spawnPane({
      ...(account ? { account } : {}),
      program: binary,
      args: ["app-server", "--listen", "stdio://"],
      cwd: opts.dir,
      env: { PATH: path, HOME: home, CODEX_HOME: home, TMPDIR: tmp, [keyEnv]: proxyKey, ...(opts.mcp ? { [opts.mcp.tokenEnv]: opts.mcp.token } : {}), NO_COLOR: "1", RUST_LOG: "warn" },
      read: [installOf(binary)],
      write: [home, opts.dir],
      connect: [portOf(proxy.url), bridgePort, ...(opts.mcp ? [portOf(opts.mcp.url)] : [])],
    }, isolation, jail);
    // The loop may still be mirroring when the child exits. Its bridge must end with it.
    app.once("exit", () => lifetime.abort());
    const spawned = new Promise<never>((_resolve, reject) => app.once("error", reject));
    spawned.catch(() => undefined);
    // Its stop, as Codex ends itself: the end of its input, on which app-server drains and exits (its status the jail's).
    // A signal to the jail kills the whole pane at once (pane.go reapPane), so it comes only if that end doesn't: SIGTERM
    // after STOP_DRAIN_MS, SIGKILL STOP_KILL_MS after that.
    stops.push(async () => {
      if (app.pid === undefined || app.exitCode !== null || app.signalCode !== null) return;
      let finish!: () => void;
      const gone = new Promise<void>((resolve) => { finish = resolve; });
      app.once("exit", finish);
      app.stdin?.end();
      // Only the slot's own user can signal a dedicated app-server. The slot waits for
      // an outstanding kill before the account goes back to the pool.
      const term = setTimeout(() => {
        if (account) void account.kill();
        else app.kill("SIGTERM");
      }, STOP_DRAIN_MS);
      const late = setTimeout(() => {
        if (!account) return void app.kill("SIGKILL");
        // If the helper failed, leave the final reap and retirement to the claim.
        // A live process must not keep the runner waiting on its pipes or exit event.
        log?.("codex-attach: app-server still running after stop, handing off to slot cleanup");
        app.stdin?.destroy();
        app.stdout?.destroy();
        app.stderr?.destroy();
        app.unref();
        finish();
      }, STOP_DRAIN_MS + STOP_KILL_MS);
      await gone;
      clearTimeout(term);
      clearTimeout(late);
    });
    // Its stderr is its log, never read as protocol: the last of it says why, when it ends before it answers.
    let tail = "";
    app.stderr!.on("data", (d: Buffer) => (tail = (tail + d.toString()).slice(-4000)));
    const upstream = startUpstream({ input: app.stdin!, output: app.stdout!, version, wellFormed: codex.wellFormed, ...(log ? { log } : {}) });
    stops.push(async () => upstream.close());
    // An end before the answer: its output's end comes before its exit, so the reason waits for the exit (and the last of
    // its stderr) a moment, and is the jail's refusal when it was one (its probe held, and the start did not).
    const closed = new Promise<number | null | NodeJS.Signals>((resolve) => app.once("close", (code, signal) => resolve(code ?? signal)));
    const why = async (fallback: () => Error): Promise<Error> => {
      const code = await Promise.race([closed, new Promise<undefined>((resolve) => void setTimeout(() => resolve(undefined), 2_000).unref())]);
      const refused = typeof code === "number" ? jailRefusal(code, tail) : undefined;
      return refused ? new Error(`the pane's jail refused to start codex app-server: ${refused}`) : fallback();
    };
    await new Promise<void>((resolve, reject) => {
      upstream.ready.then(() => resolve(), (error: unknown) => void why(() => new Error(`${(error as Error).message}: ${redact(tail).slice(-600)}`)).then(reject));
      spawned.catch(reject);
      void closed.then((code) => why(() => new Error(`codex app-server exited (${code}): ${redact(tail).slice(-600)}`)).then(reject));
      setTimeout(() => reject(new Error(`codex app-server did not answer its initialize in 30 s: ${redact(tail).slice(-600)}`)), 30_000).unref();
    });
    const ended = new Promise<string>((resolve) => app.once("exit", (code, signal) => {
      if (!stopping) resolve(`app-server exited (${code ?? signal})`);
    }));
    // Its warnings and errors (RUST_LOG=warn) in the run's log, redacted, at most LOGGED lines: a failure inside the
    // session (a TUI request it refused) is otherwise said nowhere.
    let logged = 0;
    let partial = "";
    app.stderr!.on("data", (d: Buffer) => {
      const lines = (partial + d.toString()).split("\n");
      partial = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim() || logged >= LOGGED) continue;
        logged += 1;
        log?.(`codex-attach app-server: ${redact(line).slice(0, 600)}${logged === LOGGED ? " (no more of its lines are kept)" : ""}`);
      }
    });

    // The front: the TUI's methods that app-server is offered (each screened, every other refused), and a person's
    // `!command`, which it runs in the sandbox.
    const front = await startCodexFront({
      upstream,
      token,
      bind,
      model: bareModel(opts.model.model),
      cwd: BOX_CWD,
      home,
      // Each command is work on the clock (the front counts it), so the sandbox stays while it runs.
      // A signal (a person's interrupt) cancels the call, and the computer stops the command's process group.
      // A command that uses `agentrun-secret` is granted or refused, a command not refused gets the run's operator GitHub
      // token in its environment, and both streams are cut of the pane's keys and every token handed.
      run: secretRun(async ({ argv, cwd, timeoutMs, env, maxOutput, signal }) => {
        const { client } = await box.get(() => undefined);
        let dispatched = false;
        try {
          const r = await longCall((held) => {
            dispatched = true;
            return call<{ exitCode: number | null; stdout: string; stderr: string; timedOut?: boolean }>(
              client, "exec.run", { argv: [...argv], cwd, timeoutMs, ...(env ? { env } : {}), ...(maxOutput ? { maxOutput } : {}) },
              { signal: signal ? AbortSignal.any([held, signal]) : held },
            );
          });
          return { exitCode: r.exitCode, stdout: unb64(r.stdout), stderr: unb64(r.stderr), timedOut: r.timedOut === true };
        } catch (error) {
          // Losing the claim after dispatch withholds the result, but cannot undo the command.
          if (dispatched) throw new CommandOutcomeUnknown();
          throw error;
        }
      }, opts.secrets, opts.github),
      clock,
      ...(log ? { log } : {}),
    });
    stops.push(() => front.close(ending));

    const handed = await opts.hand.put({ cli: CODEX_CLI, port: front.port, token, ...(opts.live ? { host: opts.live.host } : {}) });
    if (!handed) throw new Error("the run's claim is no longer this runner's: no session was handed over");
    stops.push(() => opts.hand.drop());
    log?.(`codex-attach: Codex session for run ${opts.runId} on port ${front.port} (app-server ${app.pid} on its stdio)`);
    return { stop: stopOnce, ended };
  } catch (error) {
    await stopAll();
    throw error;
  }
}
