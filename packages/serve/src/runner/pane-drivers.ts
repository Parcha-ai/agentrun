// EXPERIMENTAL (AGENTRUN_EXPERIMENTAL_CODEX_TUI=1): what a pane's CLI is to the pane's loop (pane-loop.ts). The loop is
// the CLI's whole claim (its run's journal, its model's booking and cap, the agent's workspace and sandbox, the agentrun
// MCP server, idling and parking) and is the same for every CLI; a driver is what differs: where the CLI keeps its
// conversations, which model it runs and how that is chosen, what it fetches before it starts, and the session's start.
//
// A session is the CLI's process here on the runner, handed over to the person's machine (agent-attach.ts) and stopped
// at the claim's end; its `ended` resolves, with why, when it ends with nobody stopping it.
import type { PaneSecrets } from "../onepassword/pane-secrets.js";
import type { PaneSlot } from "./run-child-host.js";
import type { PaneGithub } from "./pane-bridge.js";
import { chmod, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import type { ModelProxyHooks } from "@parcha/agentrun-kernel/host";
import type { AttachHandover } from "../agent-attach.js";
import { AGY_CLI, CLAUDE_CLI, CLAUDE_HARNESS, CODEX_CLI, CODEX_WIRE, PI_CLI, type AttachCli } from "../attach-clis.js";
import type { ModelRef } from "../model.js";
import { modelOn, providerFor } from "../provider.js";
import type { RunLaunch } from "../run-launch.js";
import { modelAskOf, PI_WIRES, type AdapterSpecDeps } from "./adapter-run-spec.js";
import type { ActivityClock } from "./activity-clock.js";
import type { CodexAttachModel, CodexBox } from "./codex-attach.js";
import type { SessionEnd } from "./codex-front.js";
import type { ModelRoute } from "./model-route.js";
import { scratchFolder } from "../workspace/paths.js";
import type { SectionSource } from "./pane-instructions.js";
import type { PaneMcp, PaneMcpOptions } from "./pane-mcp.js";
import { askRouteOf, type AskRoute } from "./sdk-ask.js";
import { PANE_STATE, ROLLOUT } from "./pane-rollout.js";
import type { SubagentPolicy } from "../subagents-setting.js";
import type { SecretHook } from "../secret-hook.js";

const MARK = "agentrun.pane";
export { PANE_STATE, ROLLOUT };
/** The pi session a pane was switched to (its path under sessions/), as pi said it at the switch: a woken claim goes on
 *  with it, the last one that grew when it has no file yet. */
export const PI_SESSION = `${MARK}.pi_session`;

/** The most bytes one claim of a pane's run adds to its snapshot records, as an ACP session's (its STATE_BUDGET). Past it
 *  the snapshot stops for the rest of the claim and says so, and the next claim gets the files as of its last good take. */
export const PANE_STATE_BUDGET = 8 * 1024 * 1024;
/** The most bytes a pane's snapshot records hold across all of the run's claims: each claim starts its budget anew
 *  (harness-acp STATE_BASE), and past this the run's mirror stops for good, said once in the run's timeline. The
 *  journal is read a page at a time, never in one frame. */
export const PANE_STATE_CEILING = 64 * 1024 * 1024;

/** For tests: the pane's bounds. `turnSettleMs`: how long nothing works before its turn reads ended (PANE_TURN_SETTLE_MS).
 *  `generationWaitMs`: how long a stopped request's booking waits for OpenRouter's record of it (GENERATION_WAIT_MS). */
/** `layerMs`: how long a claim waits for each instruction layer on the workspace disk (pane-folder.ts LAYER_MS).
 *  `primeMs`: how long it waits for the keys granted to its agent (pane-loop.ts PRIME_MS). */
export type PaneTimes = { readonly idleMs?: number; readonly mirrorMs?: number; readonly boxIdleMs?: number; readonly turnSettleMs?: number; readonly generationWaitMs?: number; readonly layerMs?: number; readonly primeMs?: number };

/** What the pane's loop is given by its runner, the run spec's deps and the pane's own. */
export type PaneHost = AdapterSpecDeps & {
  readonly takePaneSlot?: () => Promise<PaneSlot | undefined>;
  readonly paneTimes?: PaneTimes;
  readonly paneCodex?: { readonly binary?: string; readonly boxBinary?: string; readonly fetch?: (cache: string) => Promise<string>; readonly jail?: string };
  readonly panePi?: { readonly binary?: string };
  /** Claude Code's pane: its CLI (else the claude-agent install's, harness-install.ts), its working directory on the runner
   *  (else pane-workspace in the run's scratch folder, claudeCwd), and a test's spawn of its terminals. */
  readonly paneClaude?: { readonly binary?: string; readonly cwd?: string; readonly spawn?: unknown };
  /** For tests: agy's pinned binary (else the one its owner installed, checked) and the folder its runs' working
   *  directories are made in (else the data's pane-agy/). */
  readonly paneAgy?: { readonly binary?: string; readonly cwds?: string; readonly spawn?: unknown };
  readonly paneWeb?: (env: NodeJS.ProcessEnv) => NonNullable<PaneMcpOptions["web"]>;
  /** The sources of the sections the server generates into every pane's instructions (pane-instructions.ts), checked
   *  where the runner is composed (paneSectionSources). None: no generated section. */
  readonly instructionSections?: readonly SectionSource[];
  /** The secret hook its pane keys come from (host-keys mode, secret-hook.ts); else the process's own
   *  (processSecretHook), and with none, the pane's keys are its runner's 1Password connection's. For a test. */
  readonly secretHook?: SecretHook;
};

/** A started session: its stop (what its attached clients are told: codex-front.ts SessionEnd), and its end of its own,
 *  with why. */
export type PaneSession = { stop(end?: SessionEnd): Promise<void>; readonly ended: Promise<string> };

/** What every session is started with, whatever its CLI: the claim's sandbox maker, booking, handover and clock. */
export type PaneCommon = {
  readonly serverFacts: AdapterSpecDeps["serverFacts"];
  readonly paneSlot?: PaneSlot;
  /** The runner's claim, checked on the store's clock. The signal ends access even while the session drains. */
  readonly claim: { readonly signal: AbortSignal; underClaim<T>(operation: () => Promise<T>): Promise<T> };
  readonly runId: string;
  /** The keys the owner granted this run's agent, for a command that asks for them (pane-bridge.ts `secrets`). */
  readonly secrets?: PaneSecrets;
  /** The run's operator GitHub tokens, for each command the bridge runs (pane-bridge.ts `github`). */
  readonly github?: PaneGithub;
  readonly makeBox: (lost: (words: string) => void) => Promise<CodexBox>;
  /** A private folder of this claim's (token files), removed with the claim's folder. */
  readonly dir: string;
  readonly hooks: ModelProxyHooks;
  /** A request of the CLI's the session's model proxy refused before it was sent (PtyPaneCommon.refused). */
  readonly refused?: (refusal: { readonly status: number; readonly message: string }) => void;
  readonly effort?: string;
  /** Whether the CLI may start sub-agents of its own, and how many (subagents-setting.ts resolveSubagents). Absent: none,
   *  as before the setting. */
  readonly subagents?: SubagentPolicy;
  readonly live?: { readonly host: string; readonly bind: string };
  readonly hand: { put(handover: AttachHandover): Promise<boolean>; drop(): Promise<void> };
  /** The session's one activity clock, shared with the loop's own uses (its model requests). */
  readonly clock: ActivityClock;
  readonly boxIdleMs?: number;
  readonly path?: string;
  readonly redact: (text: string) => string;
  readonly log: (line: string) => void;
  /** The agent's own instructions, then what the claim found or made of the agent's repository (agent-repo.ts). */
  readonly instructions?: string;
  /** The run's computer has open egress (or keeps an egress this server does not read): a CLI that would read
   *  instructions or settings from its working folder reads none (codex-attach.ts sessionConfig). */
  readonly openEgress?: boolean;
};

/** The agentrun MCP server as the session is given it (pane-mcp.ts), with the agent's own MCP servers it serves. */
export type PaneMcpHandle = {
  readonly name: string;
  readonly url: string;
  readonly token: string;
  /** The env the token is handed to a CLI in that reads it from there (Codex), never written to a config. */
  readonly tokenEnv: string;
  readonly tools: readonly string[];
  readonly timeoutSec: number;
  readonly servers: PaneMcp["servers"];
};

/** The model a driver chose: what it starts the session with, its name for the booking, whether a plan bills it, and the
 *  route the cap prices it by (none for a plan's). */
export type PaneModelChoice<M> = { readonly model: M; readonly name: string; readonly plan: boolean; readonly route?: ModelRoute };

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
  /** The run the claim is of. */
  readonly run: PaneRun;
  /** Appends an entry of the driver's own to the run's journal (pi's session switch). */
  readonly journal: (kind: string, data: Record<string, unknown>) => Promise<void>;
};

/** The run a pane's claim is of. */
export type PaneRun = { readonly agentId: string; readonly runId: string; readonly slotRoot?: string };

export interface PaneDriver<M = unknown, P = unknown> {
  readonly cli: AttachCli;
  /** Reserve one account for the claim, shared by all its terminals. */
  readonly claimSlot?: boolean;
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
  sessionsOf?(host: PaneHost, run: PaneRun): string;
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
 *  onto the wire), priced by the catalog entry of whoever bills it (the run's route, `routeOf`, of its `provider/model-id`,
 *  as an SDK run's ask is priced: askRouteOf, so a vendor this host reaches only through OpenRouter is priced as the model
 *  OpenRouter runs, and no key of the vendor's own is asked for); a plan's never. Throws, in providerFor's words, for a
 *  model Codex does not run here. */
export async function paneModel(pinned: ModelRef | undefined, ref: string | undefined, env: NodeJS.ProcessEnv, routeOf: (named: string | undefined) => Promise<AskRoute>): Promise<CodexAttachModel> {
  const chosen = pinned ? { model: pinned } : await modelOn(CODEX_WIRE, env, ref, CODEX_CLI);
  if ("why" in chosen) throw new Error(chosen.why);
  const provider = providerFor(CODEX_WIRE, env, chosen.model, CODEX_CLI);
  const plan = provider.billing === "plan";
  const price = plan ? undefined : (await askRouteOf(`${provider.priceModel.provider}/${provider.priceModel.modelId}`, env, routeOf)).price;
  return { model: provider.modelId, origin: provider.origin, credential: provider.credential, ...(plan ? { plan } : {}), ...(price ? { price } : {}), ...(provider.fetch ? { fetch: provider.fetch } : {}), ...(provider.headers ? { headers: provider.headers } : {}), ...(provider.gateway ? { gateway: provider.gateway } : {}) };
}

/** Codex (codex-attach.ts): app-server on the runner, in the pane's jail where it holds (pane-jail.ts), the person's own
 *  Codex TUI attached to it. Its threads are under its home's sessions/. Its runner binary is fetched into the server's
 *  data directory, which outlives the machine's home (a hosted server's is new at each deploy), while the workspace
 *  mounts. */
export const codexDriver: PaneDriver<CodexAttachModel, string | undefined> = {
  cli: CODEX_CLI,
  claimSlot: true,
  name: "Codex",
  home: "codex-home",
  sessions: "sessions",
  prepare: async (host) => {
    if (host.paneCodex?.binary !== undefined) return host.paneCodex.binary;
    const fetch = host.paneCodex?.fetch ?? (async (cache: string) => (await import("./codex-attach.js")).runnerCodex(cache));
    const cache = join(host.data, "cache", "codex");
    const binary = await fetch(cache);
    if (host.takePaneSlot && binary.startsWith(cache + "/")) {
      // The image normally carries Codex under /opt. When fetched on demand, its first
      // pane may precede layRunFolders. Give the slot the same traverse-only parents.
      const { ATTACH_CODEX_VERSION } = await import("./codex-attach.js");
      for (const parent of [host.data, join(host.data, "cache"), cache, join(cache, ATTACH_CODEX_VERSION)]) {
        await chmod(parent, 0o711);
      }
    }
    return binary;
  },
  model: async ({ launch, revisionModel, env, host, redact }) => {
    let route: ModelRoute | undefined;
    const model = await paneModel(launch.model, revisionModel, env, async (named) => (route = await host.routeOf(named, env, "default", PI_WIRES, undefined, redact)));
    return { model, name: model.model, plan: Boolean(model.plan), ...(route ? { route } : {}) };
  },
  start: async ({ common, home, model, prepared, mcp, host }) => {
    const { startCodexAttach } = await import("./codex-attach.js");
    return startCodexAttach({
      ...common,
      home,
      model,
      ...(prepared !== undefined ? { binary: prepared } : {}),
      ...(host.paneCodex?.boxBinary ? { boxBinary: host.paneCodex.boxBinary } : {}),
      ...(host.paneCodex?.jail ? { jail: host.paneCodex.jail } : {}),
      ...(mcp ? { mcp: { name: mcp.name, url: mcp.url, tokenEnv: mcp.tokenEnv, token: mcp.token, toolTimeoutSec: mcp.timeoutSec, servers: mcp.servers } } : {}),
    });
  },
};

/** pi (pi-attach.ts): `pi --mode rpc` on the runner on the run's route, as a native pi run reaches it; `agentrun pi`'s TUI
 *  attached. Its session files are under its agent folder's sessions/. It goes on with the one it was switched to last (a
 *  /resume to an older one with no turn since leaves another file the last that grew), else the last one that grew, as
 *  the journal holds them. */
export const piDriver: PaneDriver<ModelRoute, undefined> = {
  cli: PI_CLI,
  name: "pi",
  home: "pi-agent",
  sessions: "sessions",
  model: async ({ launch, revisionModel, env, host, redact }) => {
    const route = await host.routeOf(modelAskOf(launch.model, revisionModel), env, "default", PI_WIRES, undefined, redact);
    return { model: route, name: route.model, plan: Boolean(route.provider.plan), route };
  },
  start: async ({ common, home, previous, restored, model, mcp, host, journal }) => {
    const { startPiAttach } = await import("./pi-attach.js");
    const pathOf = (kind: string) => (previous.filter((e) => e.kind === kind).at(-1)?.data as { path?: unknown } | undefined)?.path;
    const on = [pathOf(PI_SESSION), pathOf(ROLLOUT)].find((path): path is string => typeof path === "string" && restored.has(path));
    const sessions = join(home, piDriver.sessions!);
    const resume = on !== undefined ? join(sessions, on) : undefined;
    const onSession = (file: string) => {
      const path = relative(sessions, file);
      if (!path || path.startsWith("..") || isAbsolute(path)) return;
      void journal(PI_SESSION, { path }).catch((error: unknown) => common.log(`the session pi switched to could not be journaled: ${(error as Error)?.message ?? error}`));
    };
    return startPiAttach({
      ...common,
      agentDir: home,
      ...(resume ? { session: resume } : {}),
      onSession,
      route: model,
      ...(host.panePi?.binary ? { binary: host.panePi.binary } : {}),
      ...(mcp ? { mcp: { name: mcp.name, url: mcp.url, token: mcp.token, tools: mcp.tools, timeoutSec: mcp.timeoutSec, servers: mcp.servers } } : {}),
    });
  },
};

/** The folder Claude Code keeps a working directory's conversations in, under its home: the path with every character but
 *  a letter or digit made `-`. */
export const claudeProjectFolder = (cwd: string) => join(".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));

/** A slot gets a fresh working directory. The journal stores paths relative to
 *  its project folder, so a wake restores them under the new working directory. */
export const claudeCwd = (host: PaneHost, run: PaneRun) => run.slotRoot ? join(run.slotRoot, "pane-workspace") : host.paneClaude?.cwd ?? join(scratchFolder(host.data, run.agentId, run.runId), "pane-workspace");

/** The conversation a wake goes on with: the journal's last written that was restored, a subagent's file
 *  (<id>/subagents/...) standing for its parent's (<id>.jsonl). */
export function claudeResumeOf(previous: PaneStart<unknown, unknown>["previous"], restored: PaneStart<unknown, unknown>["restored"]): string | undefined {
  for (const entry of [...previous].reverse()) {
    if (entry.kind !== ROLLOUT) continue;
    const path = (entry.data as { path?: unknown } | undefined)?.path;
    if (typeof path !== "string" || !path.endsWith(".jsonl")) continue;
    const top = path.includes("/") ? `${path.slice(0, path.indexOf("/"))}.jsonl` : path;
    if (top !== ".jsonl" && restored.has(top)) return top.slice(0, -".jsonl".length);
  }
  return undefined;
}

/** The pinned Claude Code CLI of the server's claude-agent install, installed on first use as a Claude Code run's claim
 *  installs it (harness-install.ts), and checked against the harness's pins (its sha256 and version). */
async function installedClaude(host: PaneHost): Promise<string> {
  const claude = await import("@parcha/agentrun-harness-claude");
  const install = await import("../harness-install.js");
  const entry = install.HARNESS_INSTALLS[CLAUDE_HARNESS]!;
  const pins = { version: claude.CLAUDE_AGENT_SDK_VERSION, platform: claude.claudeAgentPlatform() };
  const dir = install.installDirOf(host.data, CLAUDE_HARNESS);
  const settled = await (host.installSettled ?? install.claimSettled)(entry, dir, pins);
  if (settled !== "installed") {
    const lock = host.harnessLocks?.[CLAUDE_HARNESS];
    await (host.installForClaim ?? install.installForClaim)(entry, dir, async () => pins, lock ? { lock } : {});
  }
  const cli = await install.claudeCliOf(dir, pins);
  // An image install runs from its own tree. A fresh runner may have no
  // harnesses folder at all. Only a local install needs traversable parents.
  if (host.takePaneSlot && cli) {
    const local = install.installDirOf(await realpath(host.data), CLAUDE_HARNESS);
    if (cli.startsWith(local + sep)) {
      await install.shareInstall(dir);
      for (const parent of [host.data, install.harnessesOf(host.data)]) await chmod(parent, 0o711);
    }
  }
  const checked = await claude.verifyClaudeAgentCliAsync(cli);
  if (checked instanceof Error) throw checked;
  return (checked as { path: string }).path;
}

/** A Claude pane's model: the run's route, and the output bound its CLI is started with (claudePaneOutputTokens). */
type ClaudePaneModel = { readonly route: ModelRoute; readonly outputTokens: number };

/** Claude Code (claude-attach.ts): the CLI whole on the runner under the pane's terminal host, `agentrun claude` a
 *  terminal of it, on the run's route on Anthropic's Messages. Its conversations are its home's
 *  .claude/projects/<its working directory>/<id>.jsonl; a new terminal goes on with the last one that grew. */
export const claudeDriver: PaneDriver<ClaudePaneModel, string> = {
  cli: CLAUDE_CLI,
  claimSlot: true,
  name: "Claude Code",
  home: "claude-home",
  sessions: join(".claude", "projects"),
  sessionsOf: (host, run) => claudeProjectFolder(claudeCwd(host, run)),
  keep: (path) => path.endsWith(".jsonl"),
  prepare: async (host) => host.paneClaude?.binary ?? installedClaude(host),
  model: async ({ launch, revisionModel, env, host, redact }) => {
    const route = await host.routeOf(modelAskOf(launch.model, revisionModel), env, "default", ["anthropic-messages"], undefined, redact);
    const { claudePaneOutputTokens } = await import("./claude-attach.js");
    // A translated route (a Claude model through OpenRouter: model-route.ts messagesFetch) streams every answer; Claude Code
    // asks some requests whole (a retry, a side request), so it is asked as a Messages client asks it (forMessagesClients),
    // as the headless harness's is.
    const { forMessagesClients } = await import("./model-route.js");
    const asked = route.fetch ? { ...route, fetch: forMessagesClients(route.fetch) } : route;
    return { model: { route: asked, outputTokens: claudePaneOutputTokens(host.env) }, name: route.model, plan: Boolean(route.provider.plan), route };
  },
  start: async ({ common, home, previous, restored, model, prepared, mcp, host, run }) => {
    const { startClaudeAttach } = await import("./claude-attach.js");
    const latest = claudeResumeOf(previous, restored);
    if (prepared === undefined) throw new Error("Claude Code's CLI was not prepared.");
    return startClaudeAttach({
      ...common,
      home,
      cwd: claudeCwd(host, run),
      ...(latest ? { latest } : {}),
      route: model.route,
      outputTokens: model.outputTokens,
      binary: prepared,
      ...(host.paneClaude?.spawn ? { spawn: host.paneClaude.spawn as never } : {}),
      ...(mcp ? { mcp: claudeMcpOf(mcp) } : {}),
    });
  },
};

/**
 * agy's model on a pane, as its cap prices it: the provider that sends it (providerFor, the route's fetch forwarded),
 * and the route of whoever bills it (`routeOf` of that provider's price model), priced as the catalog prices that model,
 * on the id its proxy sends. `priced` is undefined when the model has no route here (`unpricedWhy`). Shared by the
 * pane's driver and the start check of a pane run (cap-short.ts shareShortOf), so a run's start is priced as its pane is.
 */
export async function agyPricedRoute(env: NodeJS.ProcessEnv, model: ModelRef, routeOf: (named: string) => Promise<ModelRoute>): Promise<{ provider: ReturnType<typeof providerFor>; named: string; priced?: ModelRoute; unpricedWhy?: string }> {
  const provider = providerFor("gemini-generate", env, model, AGY_CLI, { forwardsRoute: true });
  // Priced as the catalog prices the model of whoever bills it. The cap prices the session's one model by the same
  // route, on the id its proxy sends. Under a cap, a model with no price here is refused at its start, in words: started,
  // its first answer would be booked at an unknown cost and the cap would refuse every request after it.
  const named = `${provider.priceModel.provider}/${provider.priceModel.modelId}`;
  try {
    return { provider, named, priced: await routeOf(named) };
  } catch (error) {
    return { provider, named, unpricedWhy: String((error as Error)?.message ?? error) };
  }
}

/** The working directory in a fresh slot still ends in the run id. A wake
 *  uses that id to move the conversation pointer to the new folder. */
export const agyCwd = (host: PaneHost, run: PaneRun) => join(run.slotRoot ? join(run.slotRoot, "pane-agy") : host.paneAgy?.cwds ?? join(scratchFolder(host.data, run.agentId, run.runId), "pane-agy"), run.runId);

/** The files of agy's home a conversation is, kept whole (they are rewritten in place: SQLite stores and protobufs), under
 *  its settings folder: each conversation's store and its implicit context, the summaries' store, its artifacts, the
 *  last conversation of each working directory, and its own state; and the projects its conversations belong to, with
 *  the one a new conversation joins. agy makes its project once and records that in its state, so a home restored with
 *  the state and without the project never gets it back, and each conversation there says its project is no longer valid.
 *  Its settings (written fresh at every start), its MCP config (the claim's tokens), its logs, its MCP schemas, its
 *  built-in files and its locks are not kept. */
export const AGY_STATE_PATHS: readonly string[] = [
  ...["conversations", "implicit", "brain", "conversation_summaries.db", "conversation_summaries.db-wal", "cache/last_conversations.json", "cache/default_project_id.txt", "jetski_state.pbtxt", "jetbox_summaries_proto.pb"].map((path) => `.gemini/antigravity-cli/${path}`),
  ".gemini/config/projects",
];

/** The route agy's pane runs on: a Gemini model on Gemini's API, serve's gateway's or one the route translates onto it
 *  (harness-agy.ts agyModel, provider.ts providerFor): its id as its proxy's path names it, its price, its upstream. */
type AgyRoute = Pick<ModelRoute, "model" | "price" | "fetch"> & { readonly provider: Omit<ModelRoute["provider"], "api"> };

/** agy (agy-attach.ts): the pinned CLI whole on the runner under the pane's terminal host, `agentrun agy` a terminal of it,
 *  on a Gemini model on Gemini's API. Its conversations are SQLite stores it rewrites in place: snapshotted whole
 *  (`state`), never appended to. */
export const agyDriver: PaneDriver<AgyRoute, string> = {
  cli: AGY_CLI,
  claimSlot: true,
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
    // The pane's proxy forwards with the route's fetch, so a Gemini model the route translates (OpenRouter's) is agy's too.
    const chosen = launch.model ? { model: launch.model } : agyModel(env, revisionModel, { route: true });
    if ("why" in chosen) throw new Error(chosen.why);
    const { provider, named, priced, unpricedWhy } = await agyPricedRoute(env, chosen.model, (ask) => host.routeOf(ask, env, "default", PI_WIRES, undefined, redact));
    if (launch.maxCostUsd !== undefined && (!priced?.price || priced.unpriced)) {
      throw new Error(`agy can't run ${named} under this run's spend cap: the model has no price on this server, so the cap can't be kept${unpricedWhy ? ` (${unpricedWhy})` : ""}.`);
    }
    const route: AgyRoute = {
      model: provider.modelId,
      ...(priced?.price ? { price: priced.price } : {}),
      ...(provider.fetch ? { fetch: provider.fetch } : {}),
      provider: { origin: provider.origin, credential: provider.credential, auth: provider.auth, ...(provider.headers ? { headers: provider.headers } : {}), ...(provider.gateway ? { gateway: provider.gateway } : {}), ...(provider.refused ? { refused: provider.refused } : {}) },
    };
    const cap: ModelRoute | undefined = priced ? { ...priced, model: provider.modelId } : undefined;
    return { model: route, name: route.model, plan: false, ...(cap ? { route: cap } : {}) };
  },
  start: async ({ common, home, model, prepared, mcp, host, run }) => {
    const { startAgyAttach } = await import("./agy-attach.js");
    if (prepared === undefined) throw new Error("agy's CLI was not prepared.");
    return startAgyAttach({
      ...common,
      home,
      cwd: agyCwd(host, run),
      route: model,
      binary: prepared,
      ...(host.paneAgy?.spawn ? { spawn: host.paneAgy.spawn as never } : {}),
      ...(mcp ? { mcp: { name: mcp.name, url: mcp.url, token: mcp.token, tools: mcp.tools, timeoutSec: mcp.timeoutSec, servers: mcp.servers } } : {}),
    });
  },
};

/** The pane's MCP server as the Claude driver hands it to Claude Code: with the agent's own servers it serves. */
export const claudeMcpOf = (mcp: PaneMcpHandle) => ({ name: mcp.name, url: mcp.url, token: mcp.token, tools: mcp.tools, timeoutSec: mcp.timeoutSec, servers: mcp.servers });

/** The driver of each CLI a pane runs. */
export const PANE_DRIVERS: Readonly<Record<AttachCli, PaneDriver<any, any>>> = { [CODEX_CLI]: codexDriver, [PI_CLI]: piDriver, [CLAUDE_CLI]: claudeDriver, [AGY_CLI]: agyDriver } as Record<AttachCli, PaneDriver<any, any>>;

/** The driver of a launch's pane. Throws for a CLI no driver runs (a launch written by a newer server). */
export function paneDriverOf(cli: unknown): PaneDriver<any, any> {
  const driver = (PANE_DRIVERS as Record<string, PaneDriver | undefined>)[String(cli)];
  if (!driver) throw new Error(`This runner runs no pane of ${String(cli)}.`);
  return driver;
}
