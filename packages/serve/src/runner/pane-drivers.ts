// EXPERIMENTAL (AGENTRUN_EXPERIMENTAL_CODEX_TUI=1): what a pane's CLI is to the pane's loop (pane-loop.ts). The loop is
// the CLI's whole claim (its run's journal, its model's booking and cap, the agent's workspace and sandbox, the agentrun
// MCP server, idling and parking) and is the same for every CLI; a driver is what differs: where the CLI keeps its
// conversations, which model it runs and how that is chosen, what it fetches before it starts, and the session's start.
//
// A session is the CLI's process here on the runner, handed over to the person's machine (agent-attach.ts) and stopped
// at the claim's end; its `ended` resolves, with why, when it ends with nobody stopping it.
import { join } from "node:path";
import type { ModelProxyHooks } from "@parcha/agentrun-kernel/host";
import type { AttachHandover } from "../agent-attach.js";
import { AGY_CLI, CLAUDE_CLI, CODEX_CLI, CODEX_WIRE, PI_CLI, type AttachCli } from "../attach-clis.js";
import type { ModelRef } from "../model.js";
import { modelOn, providerFor } from "../provider.js";
import type { RunLaunch } from "../run-launch.js";
import { modelAskOf, PI_WIRES, type AdapterSpecDeps } from "./adapter-run-spec.js";
import type { AttachTouch, CodexAttachModel, CodexBox } from "./codex-attach.js";
import type { PaneMcpOptions } from "./pane-mcp.js";

/** A piece of one of the session's files (a Codex thread, a pi session), as it grew: its path under the driver's
 *  `sessions` folder, and the text appended. */
export const ROLLOUT = "agentrun.pane.rollout";

/** A record of the snapshot of the files a CLI rewrites in place (agy's SQLite conversations): the ACP state mirror's
 *  own record (a piece of a file, by its sha256, or a file's pieces in order), read back by its restoreState. */
export const PANE_STATE = "agentrun.pane.state";
/** The most bytes a pane's snapshot records hold, as an ACP session's (its STATE_BUDGET: a quarter of the run channel's
 *  frame). Past it the snapshot stops, says so in the run's log, and the next claim starts the CLI with no store. */
export const PANE_STATE_BUDGET = 8 * 1024 * 1024;

/** For tests: the pane's bounds. */
export type PaneTimes = { readonly idleMs?: number; readonly mirrorMs?: number; readonly boxIdleMs?: number };

/** What the pane's loop is given by its runner, the run spec's deps and the pane's own. */
export type PaneHost = AdapterSpecDeps & {
  readonly paneTimes?: PaneTimes;
  readonly paneCodex?: { readonly binary?: string; readonly boxBinary?: string; readonly fetch?: (cache: string) => Promise<string> };
  readonly panePi?: { readonly binary?: string };
  /** Claude Code's pane: its CLI (else the claude-agent install's, harness-install.ts), its working directory on the runner
   *  (else <data>/pane-workspace), and a test's spawn of its terminals. */
  readonly paneClaude?: { readonly binary?: string; readonly cwd?: string; readonly spawn?: unknown };
  /** For tests: agy's pinned binary (else the one its owner installed, checked) and the folder its runs' working
   *  directories are made in (else the data's pane-agy/). */
  readonly paneAgy?: { readonly binary?: string; readonly cwds?: string; readonly spawn?: unknown };
  readonly paneWeb?: (env: NodeJS.ProcessEnv) => NonNullable<PaneMcpOptions["web"]>;
};

/** A started session: its stop, and its end of its own, with why. */
export type PaneSession = { stop(): Promise<void>; readonly ended: Promise<string> };

/** What every session is started with, whatever its CLI: the claim's sandbox maker, booking, handover and activity. */
export type PaneCommon = {
  readonly runId: string;
  readonly makeBox: () => Promise<CodexBox>;
  /** A private folder of this claim's (token files), removed with the claim's folder. */
  readonly dir: string;
  readonly hooks: ModelProxyHooks;
  readonly effort?: string;
  readonly live?: { readonly host: string; readonly bind: string };
  readonly hand: { put(handover: AttachHandover): Promise<boolean>; drop(): Promise<void> };
  readonly touch: AttachTouch;
  readonly boxIdleMs?: number;
  readonly path?: string;
  readonly redact: (text: string) => string;
  readonly log: (line: string) => void;
  /** What the claim found or made of the agent's repository, for every conversation (agent-repo.ts). */
  readonly instructions?: string;
};

/** The agentrun MCP server as the session is given it (pane-mcp.ts). */
export type PaneMcpHandle = {
  readonly name: string;
  readonly url: string;
  readonly token: string;
  /** The env the token is handed to a CLI in that reads it from there (Codex), never written to a config. */
  readonly tokenEnv: string;
  readonly tools: readonly string[];
  readonly timeoutSec: number;
};

/** The model a driver chose: what it starts the session with, its name for the booking, and whether a plan bills it. */
export type PaneModelChoice<M> = { readonly model: M; readonly name: string; readonly plan: boolean };

export type PaneModelAsk = {
  readonly launch: RunLaunch;
  /** The revision's model, the run's default when it pins none. */
  readonly revisionModel: string | undefined;
  /** The claim's model env (its keys and the run's tool plane). */
  readonly env: NodeJS.ProcessEnv;
  readonly host: PaneHost;
  readonly redact: (text: string) => string;
};

export type PaneStart<M, P> = {
  readonly common: PaneCommon;
  /** The session's home on the runner, fresh at each claim, its conversations written back from the journal. */
  readonly home: string;
  /** The journal's entries before this claim. */
  readonly previous: readonly { readonly kind: string; readonly data?: unknown }[];
  /** The conversation files written back (paths under `sessions`), each one's size. */
  readonly restored: ReadonlyMap<string, number>;
  readonly model: M;
  /** What `prepare` made, awaited. */
  readonly prepared: P | undefined;
  readonly mcp?: PaneMcpHandle;
  readonly host: PaneHost;
};

export interface PaneDriver<M = unknown, P = unknown> {
  readonly cli: AttachCli;
  /** The CLI as a person says it: in the run's log and its failures. */
  readonly name: string;
  /** The session's home, a folder of the claim's. */
  readonly home: string;
  /** Where in its home the CLI keeps its conversations, files it only ever appends to: mirrored into the run's journal as
   *  they grow and written back at the next claim. None: a CLI that keeps no such files (agy: `state`). */
  readonly sessions?: string;
  /** Files of its home it rewrites in place (agy's SQLite conversations), each path in its home a file or a folder:
   *  snapshotted whole into the run's journal at each mirror and once the session stopped (only what changed, in pieces
   *  kept by their sha256: the ACP state mirror), and written back at the next claim. `skip`: paths under them never
   *  taken (written fresh at every start). */
  readonly state?: { readonly paths: readonly string[]; readonly skip?: readonly string[] };
  /** Where they are on this runner, when that depends on it (Claude Code keys them by its working directory): else
   *  `sessions`. */
  sessionsOf?(host: PaneHost): string;
  /** Which files under it are conversations (a path under it, with "/"): else every file. */
  keep?(path: string): boolean;
  /** Started as the claim starts, alongside the workspace's mount and the repository's clone (a binary fetched). */
  prepare?(host: PaneHost): Promise<P>;
  model(ask: PaneModelAsk): Promise<PaneModelChoice<M>>;
  start(start: PaneStart<M, P>): Promise<PaneSession>;
}

/** The pane's model, sent as a Codex run's is (adapters.ts codexOf), since its session is Codex: on Codex's wire, the run's
 *  pinned model (else the one that wire chooses for the revision's `ref`) where providerFor sends it there (OpenAI's or
 *  OpenRouter's Responses API, serve's gateway, the ChatGPT plan, or the route's own translation for a model it translates
 *  onto the wire), priced by the catalog entry of whoever bills it (`priceOf`, by its `provider/model-id`); a plan's never.
 *  Throws, in providerFor's words, for a model Codex does not run here. */
export async function paneModel(pinned: ModelRef | undefined, ref: string | undefined, env: NodeJS.ProcessEnv, priceOf: (named: string) => Promise<CodexAttachModel["price"]>): Promise<CodexAttachModel> {
  const chosen = pinned ? { model: pinned } : await modelOn(CODEX_WIRE, env, ref, CODEX_CLI);
  if ("why" in chosen) throw new Error(chosen.why);
  const provider = providerFor(CODEX_WIRE, env, chosen.model, CODEX_CLI);
  const plan = provider.billing === "plan";
  const price = plan ? undefined : await priceOf(`${provider.priceModel.provider}/${provider.priceModel.modelId}`);
  return { model: provider.modelId, origin: provider.origin, credential: provider.credential, ...(plan ? { plan } : {}), ...(price ? { price } : {}), ...(provider.fetch ? { fetch: provider.fetch } : {}), ...(provider.headers ? { headers: provider.headers } : {}) };
}

/** Codex (codex-attach.ts): app-server on the runner, the person's own Codex TUI attached to it. Its threads are under
 *  its home's sessions/. Its runner binary is fetched into the server's data directory, which outlives the machine's
 *  home (a hosted server's is new at each deploy), while the workspace mounts. */
export const codexDriver: PaneDriver<CodexAttachModel, string | undefined> = {
  cli: CODEX_CLI,
  name: "Codex",
  home: "codex-home",
  sessions: "sessions",
  prepare: async (host) => {
    if (host.paneCodex?.binary !== undefined) return host.paneCodex.binary;
    const fetch = host.paneCodex?.fetch ?? (async (cache: string) => (await import("./codex-attach.js")).runnerCodex(cache));
    return fetch(join(host.data, "cache", "codex"));
  },
  model: async ({ launch, revisionModel, env, host, redact }) => {
    const model = await paneModel(launch.model, revisionModel, env, async (named) => (await host.routeOf(named, env, "default", PI_WIRES, undefined, redact)).price);
    return { model, name: model.model, plan: Boolean(model.plan) };
  },
  start: async ({ common, home, model, prepared, mcp, host }) => {
    const { startCodexAttach } = await import("./codex-attach.js");
    return startCodexAttach({
      ...common,
      home,
      model,
      ...(prepared !== undefined ? { binary: prepared } : {}),
      ...(host.paneCodex?.boxBinary ? { boxBinary: host.paneCodex.boxBinary } : {}),
      ...(mcp ? { mcp: { name: mcp.name, url: mcp.url, tokenEnv: mcp.tokenEnv, token: mcp.token, toolTimeoutSec: mcp.timeoutSec } } : {}),
    });
  },
};

type PiRoute = Awaited<ReturnType<AdapterSpecDeps["routeOf"]>>;

/** pi (pi-attach.ts): `pi --mode rpc` on the runner on the run's route, as a native pi run reaches it; `agentrun pi`'s TUI
 *  attached. Its session files are under its agent folder's sessions/; it goes on with the last one that grew. */
export const piDriver: PaneDriver<PiRoute, undefined> = {
  cli: PI_CLI,
  name: "pi",
  home: "pi-agent",
  sessions: "sessions",
  model: async ({ launch, revisionModel, env, host, redact }) => {
    const route = await host.routeOf(modelAskOf(launch.model, revisionModel), env, "default", PI_WIRES, undefined, redact);
    return { model: route, name: route.model, plan: Boolean(route.provider.plan) };
  },
  start: async ({ common, home, previous, restored, model, mcp, host }) => {
    const { startPiAttach } = await import("./pi-attach.js");
    const last = previous.filter((e) => e.kind === ROLLOUT).at(-1)?.data as { path?: unknown } | undefined;
    const resume = typeof last?.path === "string" && restored.has(last.path) ? join(home, piDriver.sessions!, last.path) : undefined;
    return startPiAttach({
      ...common,
      agentDir: home,
      ...(resume ? { session: resume } : {}),
      route: model,
      ...(host.panePi?.binary ? { binary: host.panePi.binary } : {}),
      ...(mcp ? { mcp: { name: mcp.name, url: mcp.url, token: mcp.token, tools: mcp.tools, timeoutSec: mcp.timeoutSec } } : {}),
    });
  },
};

/** The folder Claude Code keeps a working directory's conversations in, under its home: the path with every character but
 *  a letter or digit made `-`. */
export const claudeProjectFolder = (cwd: string) => join(".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));

/** Claude Code's working directory on a runner: an empty folder of the server's, the same at every claim (its
 *  conversations' folder is keyed by it). */
export const claudeCwd = (host: PaneHost) => host.paneClaude?.cwd ?? join(host.data, "pane-workspace");

/** The pinned Claude Code CLI of the server's claude-agent install, installed on first use as a Claude Code run's claim
 *  installs it (harness-install.ts), and checked against the harness's pins (its sha256 and version). */
async function installedClaude(host: PaneHost): Promise<string> {
  const claude = await import("@parcha/agentrun-harness-claude");
  const install = await import("../harness-install.js");
  const entry = install.HARNESS_INSTALLS[CLAUDE_CLI]!;
  const pins = { version: claude.CLAUDE_AGENT_SDK_VERSION, platform: claude.claudeAgentPlatform() };
  const dir = install.installDirOf(host.data, CLAUDE_CLI);
  const settled = await (host.installSettled ?? install.claimSettled)(entry, dir, pins);
  if (settled !== "installed") {
    const lock = host.harnessLocks?.[CLAUDE_CLI];
    await (host.installForClaim ?? install.installForClaim)(entry, dir, async () => pins, lock ? { lock } : {});
  }
  const cli = await install.claudeCliOf(dir, pins);
  const checked = await claude.verifyClaudeAgentCliAsync(cli);
  if (checked instanceof Error) throw checked;
  return (checked as { path: string }).path;
}

/** Claude Code (claude-attach.ts): the CLI whole on the runner under the pane's terminal host, `agentrun claude` a
 *  terminal of it, on the run's route on Anthropic's Messages. Its conversations are its home's
 *  .claude/projects/<its working directory>/<id>.jsonl; a new terminal goes on with the last one that grew. */
export const claudeDriver: PaneDriver<PiRoute, string> = {
  cli: CLAUDE_CLI,
  name: "Claude Code",
  home: "claude-home",
  sessions: join(".claude", "projects"),
  sessionsOf: (host) => claudeProjectFolder(claudeCwd(host)),
  keep: (path) => path.endsWith(".jsonl"),
  prepare: async (host) => host.paneClaude?.binary ?? installedClaude(host),
  model: async ({ launch, revisionModel, env, host, redact }) => {
    const route = await host.routeOf(modelAskOf(launch.model, revisionModel), env, "default", ["anthropic-messages"], undefined, redact);
    return { model: route, name: route.model, plan: Boolean(route.provider.plan) };
  },
  start: async ({ common, home, previous, restored, model, prepared, mcp, host }) => {
    const { startClaudeAttach } = await import("./claude-attach.js");
    const last = previous.filter((e) => e.kind === ROLLOUT).at(-1)?.data as { path?: unknown } | undefined;
    const path = typeof last?.path === "string" && restored.has(last.path) ? last.path : undefined;
    const latest = path && !path.includes("/") && path.endsWith(".jsonl") ? path.slice(0, -".jsonl".length) : undefined;
    if (prepared === undefined) throw new Error("Claude Code's CLI was not prepared.");
    return startClaudeAttach({
      ...common,
      home,
      cwd: claudeCwd(host),
      ...(latest ? { latest } : {}),
      route: model,
      binary: prepared,
      ...(host.paneClaude?.spawn ? { spawn: host.paneClaude.spawn as never } : {}),
      ...(mcp ? { mcp: { name: mcp.name, url: mcp.url, token: mcp.token, tools: mcp.tools, timeoutSec: mcp.timeoutSec } } : {}),
    });
  },
};

/** agy's working directory on a runner for run `runId`: a folder of the run's own, the same at every claim of the run (agy
 *  keys its last conversation by it), its agent file the claim's alone. */
export const agyCwd = (host: PaneHost, runId: string) => join(host.paneAgy?.cwds ?? join(host.data, "pane-agy"), runId);

/** The files of agy's home a conversation is, kept whole (they are rewritten in place: SQLite stores and protobufs), under
 *  its settings folder: each conversation's store and its implicit context, the summaries' store, its artifacts, the
 *  last conversation of each working directory, and its own state. Its settings (written fresh at every start), its logs,
 *  its MCP schemas, its built-in files and its locks are not. */
export const AGY_STATE_PATHS: readonly string[] = ["conversations", "implicit", "brain", "conversation_summaries.db", "conversation_summaries.db-wal", "cache/last_conversations.json", "jetski_state.pbtxt", "jetbox_summaries_proto.pb"].map((path) => `.gemini/antigravity-cli/${path}`);

/** The route agy's pane runs on: a Gemini model of serve's gateway alone, on Gemini's API (harness-agy.ts agyModel). */
type AgyRoute = { readonly model: string; readonly price?: PiRoute["price"]; readonly provider: Omit<PiRoute["provider"], "api"> };

/** agy (agy-attach.ts): the pinned CLI whole on the runner under the pane's terminal host, `agentrun agy` a terminal of it,
 *  on a Gemini model of serve's gateway. Its conversations are SQLite stores it rewrites in place: snapshotted whole
 *  (`state`), never appended to. */
export const agyDriver: PaneDriver<AgyRoute, string> = {
  cli: AGY_CLI,
  name: "agy",
  home: "agy-home",
  state: { paths: AGY_STATE_PATHS },
  prepare: async (host) => {
    if (host.paneAgy?.binary) return host.paneAgy.binary;
    const { agyMissing } = await import("../harness-agy.js");
    const found = await agyMissing(host.env);
    if ("missing" in found) throw Object.assign(new Error(found.missing.message), { code: found.missing.code });
    return found.binary;
  },
  model: async ({ launch, revisionModel, env, host, redact }) => {
    const { agyModel } = await import("../harness-agy.js");
    const chosen = launch.model ? { model: launch.model } : agyModel(env, revisionModel);
    if ("why" in chosen) throw new Error(chosen.why);
    const provider = providerFor("gemini-generate", env, chosen.model, AGY_CLI);
    // Priced as the catalog prices the gateway's model; a model it has no price for is booked at an unknown cost.
    const price = await host.routeOf(`${provider.priceModel.provider}/${provider.priceModel.modelId}`, env, "default", PI_WIRES, undefined, redact).then((route) => route.price, () => undefined);
    const route: AgyRoute = { model: provider.modelId, ...(price ? { price } : {}), provider: { origin: provider.origin, credential: provider.credential, auth: provider.auth, ...(provider.headers ? { headers: provider.headers } : {}), ...(provider.refused ? { refused: provider.refused } : {}) } };
    return { model: route, name: route.model, plan: false };
  },
  start: async ({ common, home, model, prepared, mcp, host }) => {
    const { startAgyAttach } = await import("./agy-attach.js");
    if (prepared === undefined) throw new Error("agy's CLI was not prepared.");
    return startAgyAttach({
      ...common,
      home,
      cwd: agyCwd(host, common.runId),
      route: model,
      binary: prepared,
      ...(host.paneAgy?.spawn ? { spawn: host.paneAgy.spawn as never } : {}),
      ...(mcp ? { mcp: { name: mcp.name, url: mcp.url, token: mcp.token, tools: mcp.tools, timeoutSec: mcp.timeoutSec } } : {}),
    });
  },
};

/** The driver of each CLI a pane runs. */
export const PANE_DRIVERS: Readonly<Record<AttachCli, PaneDriver<any, any>>> = { [CODEX_CLI]: codexDriver, [PI_CLI]: piDriver, [CLAUDE_CLI]: claudeDriver, [AGY_CLI]: agyDriver } as Record<AttachCli, PaneDriver<any, any>>;

/** The driver of a launch's pane. Throws for a CLI no driver runs (a launch written by a newer server). */
export function paneDriverOf(cli: unknown): PaneDriver<any, any> {
  const driver = (PANE_DRIVERS as Record<string, PaneDriver | undefined>)[String(cli)];
  if (!driver) throw new Error(`This runner runs no pane of ${String(cli)}.`);
  return driver;
}
