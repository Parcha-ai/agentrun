// EXPERIMENTAL (AGENTRUN_EXPERIMENTAL_CODEX_TUI=1, a run started with `pane: "claude"`, pane-loop.ts): a pane's live
// Claude Code, for a person's terminal (`agentrun claude`) to attach to through the server (agent-attach.ts).
//
// Claude Code has no protocol a client of ours could draw: its terminal UI is the CLI. So the CLI runs here on the runner
// whole, the pinned build every Claude Code run here runs (harness-install.ts: the claude-agent install, its sha256
// checked against the harness's pins), under a pseudo-terminal of the pane's terminal host (pty-host.ts), and the
// person's terminal is that terminal, piped. Each conversation is a terminal of the host, its CLI process.
//
// Three places, as every pane: the loop (Claude Code) here; every command and file in the agent's sandbox, never here;
// the web and the run's MCP tools on the server. Claude Code is started with its built-in tools cut to those that read
// nothing here (CLAUDE_PANE_BUILTINS): its Bash, whose every command its shell prefix (CLAUDE_CODE_SHELL_PREFIX, pane-sh.ts)
// sends to the session's tool bridge (pane-bridge.ts), which runs it in the sandbox; its planning, questions, tasks and
// subagents, which run no tool of their own. Its files are a second MCP server's, this session's own (`sandbox`,
// pane-mcp.ts with its sandbox tools alone: pi's read, write and edit, each run in the sandbox through the same bridge);
// the web is the pane's agentrun MCP server's web_search and web_fetch (the server's own), beside push_branch and
// open_pull_request. No setting, CLAUDE.md, skill, plugin, hook or MCP server of the runner's
// loads: its settings are its home's alone (--setting-sources user), written fresh here, and its MCP servers this one
// (--strict-mcp-config).
//
// Its working directory on the runner (`cwd`) is an empty folder of the server's, the same on every claim on this server
// (Claude Code keys a conversation's folder by it); the sandbox gets a link at that path to /workspace before each
// command, so a path the model read in its system prompt names the same files there.
//
// Its model requests go through a model proxy of the run's own (the kernel's startModelProxy, under claude-agent's policy
// with the tools above, and the one beta its terminal UI adds), admitted and booked by the pane's booking (`hooks`):
// Claude Code holds no provider credential, only the proxy's key.
import { randomBytes } from "node:crypto";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ModelProxyHooks, ProviderPolicy } from "@parcha/agentrun-kernel/host";
import type { AttachHandover } from "../agent-attach.js";
import { CLAUDE_CLI } from "../attach-clis.js";
import { activityClock, type ActivityClock } from "./activity-clock.js";
import { BOX_CWD, BOX_IDLE_MS, type CodexBox, sharedBox } from "./codex-attach.js";
import type { ModelRoute } from "./model-route.js";
import { startPaneBridge } from "./pane-bridge.js";
import { claudeProjectFolder } from "./pane-drivers.js";
import { RUNNER_CWD_ENV } from "./pane-sh.js";
import { type PtyAsk, type PtyHost, type PtyProgram, startPtyHost } from "./pty-host.js";

/** Claude Code's built-in tools a pane offers: the ones that read and run nothing on the runner. Bash's commands run in
 *  the sandbox (its shell prefix); the rest run no tool of their own. Its file, search, web, notebook and skill tools are
 *  off: the pane MCP server's stand in for them. */
export const CLAUDE_PANE_BUILTINS = ["Bash", "Agent", "AskUserQuestion", "EnterPlanMode", "ExitPlanMode", "TaskCreate", "TaskGet", "TaskList", "TaskUpdate", "TaskStop"] as const;

/** The `anthropic-beta` value the pinned CLI's terminal UI sends that its headless sessions never do. */
export const CLAUDE_PANE_BETA = "redact-thinking-2026-02-12";

/** The session's own MCP server of the sandbox's files. */
export const CLAUDE_SANDBOX_MCP = "sandbox";

/** The name Claude Code gives an MCP server's tool: `mcp__<server>__<tool>`. */
export const claudeMcpToolName = (server: string, tool: string) => `mcp__${server}__${tool}`;


/** A conversation's id as Claude Code names its file (`<id>.jsonl`): what a resume may name. */
const SESSION_ID = /^[A-Za-z0-9-]{1,100}$/;

/** The shell prefix's program: this package's own, beside this file. */
export const PANE_SH = fileURLToPath(new URL("./pane-sh.js", import.meta.url));

export type ClaudeAttachOptions = {
  readonly runId: string;
  /** The sandbox, got now, the agent's workspace at /workspace: asked when a command needs one and the session has none.
   *  `lost` is told, with serve's words, when its provider is found to have lost it: the session lets it go then, so the
   *  next command makes a new one. */
  readonly makeBox: (lost: (words: string) => void) => Promise<CodexBox>;
  /** Claude Code's home (HOME): its conversations under claudeProjectFolder(cwd), kept by the caller. Its settings are
   *  written fresh here. Never removed here. */
  readonly home: string;
  /** Claude Code's working directory on the runner: an empty folder of the server's, made here when missing. */
  readonly cwd: string;
  /** The conversation the journal's last piece grew (its id): the one a new terminal goes on with when no conversation
   *  has grown on this claim. */
  readonly latest?: string;
  /** A private folder of this claim's: the bridge's token, the MCP config, the shell prefix. Removed at the stop. */
  readonly dir: string;
  /** The run's model route, on Anthropic's Messages. */
  readonly route: Pick<ModelRoute, "provider" | "model" | "price" | "fetch">;
  readonly hooks: ModelProxyHooks;
  /** The run's effort (low, medium, high): Claude Code's. */
  readonly effort?: string;
  /** What the model is told beside Claude Code's own system prompt (the agent's repository, as found or made). */
  readonly instructions?: string;
  /** The pane's MCP server (pane-mcp.ts), its sandbox tools among its tools. */
  readonly mcp?: { readonly name: string; readonly url: string; readonly token: string; readonly tools: readonly string[]; readonly timeoutSec?: number };
  readonly live?: { readonly host: string; readonly bind: string };
  readonly hand: { put(handover: AttachHandover): Promise<boolean>; drop(): Promise<void> };
  /** The session's activity clock, shared with the caller's own uses (its model requests): a command in the sandbox is
   *  work, a terminal connected an attach. Default: a clock of its own. */
  readonly clock?: ActivityClock;
  readonly boxIdleMs?: number;
  readonly path?: string;
  readonly redact?: (text: string) => string;
  readonly log?: (line: string) => void;
  /** The pinned CLI (the driver's prepare: harness-install.ts claudeCliOf, checked). */
  readonly binary: string;
  /** For tests: the policy (else claude-agent's with the pane's tools), and the terminal host's spawn. */
  readonly policy?: ProviderPolicy;
  readonly spawn?: Parameters<typeof startPtyHost>[0]["spawn"];
};

export type ClaudeAttach = { stop(): Promise<void>; readonly ended: Promise<string>; readonly host: PtyHost };

/** A word for a POSIX shell: in single quotes, each one in it closed, escaped and opened again. */
const shellWord = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

/** The text a command runs after in the sandbox: a link at `cwd` to the workspace, made when nothing is there (its parent
 *  made first); quiet, whatever it finds. */
export function linkScript(cwd: string): string {
  if (cwd === BOX_CWD) return "";
  return `{ [ -e ${shellWord(cwd)} ] || { mkdir -p ${shellWord(dirname(cwd))} && ln -s ${BOX_CWD} ${shellWord(cwd)}; }; } >/dev/null 2>&1; `;
}

/** Claude Code's settings and state in its home: onboarding done, the working directory trusted, Bash and the pane's MCP
 *  tools allowed (each runs in the sandbox, or on the server), and nothing that would update or report. */
export async function claudeHomeFiles(home: string, cwd: string, mcpNames: readonly string[]): Promise<void> {
  await mkdir(join(home, ".claude"), { recursive: true, mode: 0o700 });
  const state = {
    hasCompletedOnboarding: true,
    theme: "dark",
    autoUpdates: false,
    bypassPermissionsModeAccepted: false,
    // The first-run notes and offers that would stand between a person and the prompt; the pane's mode is its own.
    hasSeenAutoDefaultNudge: true,
    hasSeenAutoDefaultNotice: true,
    hasSeenTasksHint: true,
    hasSeenEffortMediumNudge: true,
    hasSeenEffortMediumNudgeB: true,
    hasIdeOnboardingBeenShown: { vscode: true },
    hasIdeAutoConnectDialogBeenShown: true,
    autoModeOptInDismissed: true,
    chromeInstallUpsellDismissed: true,
    daemonInstallPromptDismissed: true,
    projects: { [cwd]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true, allowedTools: [] } },
  };
  await writeFile(join(home, ".claude.json"), JSON.stringify(state, null, 2), { mode: 0o600 });
  const settings = { permissions: { allow: ["Bash", ...mcpNames.map((name) => `mcp__${name}`)], defaultMode: "acceptEdits" }, autoUpdates: false, includeCoAuthoredBy: false };
  await writeFile(join(home, ".claude", "settings.json"), JSON.stringify(settings, null, 2), { mode: 0o600 });
}

/** The conversation a new terminal goes on with: the newest conversation file that grew since `since`, else `latest`
 *  (the journal's), when its file is there. */
export async function latestConversation(folder: string, since: number, latest: string | undefined): Promise<string | undefined> {
  const names = (await readdir(folder).catch(() => [] as string[])).filter((name) => name.endsWith(".jsonl"));
  let best: { id: string; at: number } | undefined;
  for (const name of names) {
    const at = (await stat(join(folder, name)).catch(() => undefined))?.mtimeMs;
    if (at === undefined || at < since) continue;
    if (!best || at > best.at) best = { id: name.slice(0, -".jsonl".length), at };
  }
  if (best) return best.id;
  return latest && names.includes(`${latest}.jsonl`) ? latest : undefined;
}

/** Starts the pane's Claude Code: the bridge, the run's model proxy, Claude Code's home, then the terminal host and the
 *  hand-over. No terminal runs until a person attaches; no sandbox is made until a command needs one. A failure at any
 *  step leaves nothing running and throws. */
export async function startClaudeAttach(opts: ClaudeAttachOptions): Promise<ClaudeAttach> {
  const { log } = opts;
  const redact = opts.redact ?? ((text: string) => text);
  const { startModelProxy } = await import("@parcha/agentrun-kernel/host");
  const stops: (() => Promise<void>)[] = [];
  const stopAll = async () => {
    for (const stop of stops.splice(0).reverse()) await stop().catch(() => undefined);
  };
  let stopped: Promise<void> | undefined;
  const stopOnce = () => (stopped ??= (async () => {
    await stopAll();
    log?.("claude-attach: stopped");
  })());
  const startedAt = Date.now();
  try {
    await mkdir(opts.dir, { recursive: true, mode: 0o700 });
    stops.push(() => rm(opts.dir, { recursive: true, force: true }));
    await mkdir(opts.cwd, { recursive: true, mode: 0o700 });

    // Let go on the session's one clock, as Codex's and pi's are: never while a command or a model turn runs. A sandbox
    // its provider lost is let go (only while it is still the current one), so the next command makes a new one.
    const clock = opts.clock ?? activityClock();
    const box = sharedBox<CodexBox>(async () => {
      let self: (CodexBox & { release(): Promise<void> }) | undefined;
      const made = await opts.makeBox((words) => {
        if (self) void box.drop(`it was lost: ${words}`, self);
      });
      self = made;
      return made;
    }, opts.boxIdleMs ?? BOX_IDLE_MS, clock, log && ((line) => log(`claude-attach: ${line}`)));
    stops.push(() => box.drop("the session stopped"));
    const link = linkScript(opts.cwd);
    const bridge = await startPaneBridge({ box, dir: opts.dir, clock, ...(link ? { command: (command: string) => `${link}${command}` } : {}) });
    stops.push(() => bridge.close());
    // The sandbox's files, an MCP server of the session's own over the same bridge, on loopback behind its own token.
    const { startPaneMcp } = await import("./pane-mcp.js");
    const files = await startPaneMcp({ sandbox: { env: bridge.env, cwd: opts.cwd }, journal: async () => undefined, redact, ...(log ? { log: (line: string) => log(`claude-attach: ${line}`) } : {}) });
    stops.push(() => files.close());

    const offered = [
      ...CLAUDE_PANE_BUILTINS,
      ...files.tools.map((tool) => claudeMcpToolName(CLAUDE_SANDBOX_MCP, tool)),
      ...(opts.mcp?.tools ?? []).map((tool) => claudeMcpToolName(opts.mcp!.name, tool)),
    ];
    const policy = opts.policy ?? (await import("@parcha/agentrun-harness-claude")).anthropicPolicy({ model: opts.route.model, tools: [], builtins: offered, ...(opts.route.provider.auth ? { auth: opts.route.provider.auth } : {}), betas: [CLAUDE_PANE_BETA] });
    const proxyKey = randomBytes(32).toString("base64url");
    const proxy = await startModelProxy(
      {
        policy,
        hooks: opts.hooks,
        model: opts.route.model,
        origin: opts.route.provider.origin,
        credential: async () => (await opts.route.provider.credential()) ?? "",
        ...(opts.route.provider.refused ? { credentialRefused: opts.route.provider.refused } : {}),
        ...(opts.route.price ? { price: opts.route.price as never } : {}),
        ...(opts.route.fetch ? { fetch: opts.route.fetch } : {}),
        ...(opts.route.provider.headers ? { headers: opts.route.provider.headers } : {}),
        redact,
        ...(log ? { log: (message: string, detail?: Record<string, unknown>) => log(`claude-attach model: ${message}${detail ? ` ${JSON.stringify(detail).slice(0, 300)}` : ""}`) } : {}),
      },
      proxyKey,
    );
    stops.push(() => proxy.close());

    await claudeHomeFiles(opts.home, opts.cwd, [CLAUDE_SANDBOX_MCP, ...(opts.mcp ? [opts.mcp.name] : [])]);
    const conversations = join(opts.home, claudeProjectFolder(opts.cwd));
    await mkdir(conversations, { recursive: true, mode: 0o700 });
    // The MCP config, the servers' tokens in it: a file of the private folder (0700), readable by this user alone.
    const mcpConfig = join(opts.dir, "mcp.json");
    const server = (url: string, token: string) => ({ type: "http", url, headers: { Authorization: `Bearer ${token}` } });
    const servers = { [CLAUDE_SANDBOX_MCP]: server(files.url, files.token), ...(opts.mcp ? { [opts.mcp.name]: server(opts.mcp.url, opts.mcp.token) } : {}) };
    await writeFile(mcpConfig, JSON.stringify({ mcpServers: servers }), { mode: 0o600 });
    const instructions = join(opts.dir, "instructions.md");
    const told = [
      `Your working directory, ${opts.cwd}, is the agent's workspace: every command you run and every file you read or write is in the agent's sandbox, where the same files are at ${BOX_CWD} (and at ${opts.cwd}).`,
      ...(opts.instructions ? [opts.instructions] : []),
    ].join("\n\n");
    await writeFile(instructions, told, { mode: 0o600 });
    // The shell prefix: one program, a word Claude Code's shell runs before each command (its whole text as one argument).
    const prefix = join(opts.dir, "pane-sh");
    await writeFile(prefix, `#!/bin/sh\nexec ${shellWord(process.execPath)} ${shellWord(PANE_SH)} "$@"\n`, { mode: 0o700 });

    const env: Record<string, string> = {
      PATH: opts.path ?? "/usr/bin:/bin",
      HOME: opts.home,
      LANG: "C.UTF-8",
      SHELL: "/bin/bash",
      // The sandbox's /tmp too: Claude Code writes a command's working directory to a file of its TMPDIR, in the command.
      TMPDIR: "/tmp",
      ANTHROPIC_BASE_URL: proxy.url,
      ANTHROPIC_AUTH_TOKEN: proxyKey,
      ANTHROPIC_MODEL: opts.route.model,
      ANTHROPIC_SMALL_FAST_MODEL: opts.route.model,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: opts.route.model,
      ANTHROPIC_DEFAULT_SONNET_MODEL: opts.route.model,
      ANTHROPIC_DEFAULT_OPUS_MODEL: opts.route.model,
      CLAUDE_CODE_SUBAGENT_MODEL: opts.route.model,
      CLAUDE_CODE_SHELL_PREFIX: prefix,
      CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1",
      CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: "1",
      CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: "1",
      DISABLE_AUTOUPDATER: "1",
      DISABLE_UPDATES: "1",
      DISABLE_INSTALLATION_CHECKS: "1",
      DISABLE_TELEMETRY: "1",
      DISABLE_ERROR_REPORTING: "1",
      DISABLE_BUG_COMMAND: "1",
      DISABLE_FEEDBACK_COMMAND: "1",
      DISABLE_LOGIN_COMMAND: "1",
      DISABLE_INSTALL_GITHUB_APP_COMMAND: "1",
      ENABLE_TOOL_SEARCH: "false",
      ...(opts.mcp?.timeoutSec ? { MCP_TOOL_TIMEOUT: String(opts.mcp.timeoutSec * 1000) } : {}),
      [RUNNER_CWD_ENV]: opts.cwd,
      ...bridge.env,
    };
    const base = [
      "--setting-sources", "user",
      "--strict-mcp-config", "--mcp-config", mcpConfig,
      "--tools", CLAUDE_PANE_BUILTINS.join(","),
      "--permission-mode", "acceptEdits",
      "--model", opts.route.model,
      ...(opts.effort ? ["--effort", opts.effort] : []),
      "--append-system-prompt-file", instructions,
    ];
    const program = async (ask: PtyAsk): Promise<PtyProgram> => {
      let resume: string[] = [];
      if (ask.resume && SESSION_ID.test(ask.resume)) resume = ["--resume", ask.resume];
      else if (ask.pick) resume = ["--resume"];
      else if (ask.continue) {
        const id = await latestConversation(conversations, startedAt, opts.latest);
        if (id) resume = ["--resume", id];
      }
      return { file: opts.binary, args: [...base, ...resume], cwd: opts.cwd, env };
    };
    const host = await startPtyHost({
      program,
      ...(opts.live ? { bind: opts.live.bind } : {}),
      touch: clock.attach,
      ...(log ? { log: (line: string) => log(`claude-attach ${redact(line)}`) } : {}),
      ...(opts.spawn ? { spawn: opts.spawn } : {}),
    });
    stops.push(() => host.stop());

    const handed = await opts.hand.put({ cli: CLAUDE_CLI, port: host.port, token: host.token, ...(opts.live ? { host: opts.live.host } : {}) });
    if (!handed) throw new Error("the run's claim is no longer this runner's: no session was handed over");
    stops.push(() => opts.hand.drop());
    log?.(`claude-attach: Claude Code's terminal host for run ${opts.runId} on port ${host.port}`);
    // A pane of terminals ends with its claim alone: a conversation's CLI that ends is that terminal's, and the next attach
    // starts another.
    return { stop: stopOnce, ended: new Promise<string>(() => undefined), host };
  } catch (error) {
    await stopAll();
    throw error;
  }
}
