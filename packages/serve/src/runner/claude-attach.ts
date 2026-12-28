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
// Its working directory on the runner (`cwd`) is an empty folder of the run's own, the same on every claim of the run
// (Claude Code keys a conversation's folder by it); the sandbox gets a link at that path to /workspace before each
// command, so a path the model read in its system prompt names the same files there.
//
// Its model requests go through a model proxy of the run's own (the kernel's startModelProxy, under claude-agent's policy
// with the tools above, and the one beta its terminal UI adds), admitted and booked by the pane's booking (`hooks`):
// Claude Code holds no provider credential, only the proxy's key.
import { copyFile, mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ProviderPolicy } from "@parcha/agentrun-kernel/host";
import { CLAUDE_CLI } from "../attach-clis.js";
import { servePath } from "../serve-file.js";
import { BOX_CWD } from "./codex-attach.js";
import { claudeProjectFolder } from "./pane-drivers.js";
import type { PtyAsk, PtyProgram } from "./pty-host.js";
import { installOf, portOf } from "./pane-jail.js";
import type { ModelRoute } from "./model-route.js";
import { type PtyPane, type PtyPaneCommon, type PtyPaneJailed, runnerMachineNote } from "./pty-pane.js";
import type { SubagentPolicy } from "../subagents-setting.js";

/** Claude Code's built-in tools a pane offers: the ones that read and run nothing on the runner. Bash's commands run in
 *  the sandbox (its shell prefix); the rest run no tool of their own. Its file, search, web, notebook and skill tools are
 *  off: the pane MCP server's stand in for them. */
export const CLAUDE_PANE_BUILTINS = ["Bash", "Agent", "AskUserQuestion", "EnterPlanMode", "ExitPlanMode", "TaskCreate", "TaskGet", "TaskList", "TaskUpdate", "TaskStop"] as const;

/** The built-ins a pane offers under its sub-agents setting: CLAUDE_PANE_BUILTINS, without `Agent` when the setting turns
 *  sub-agents off. No setting: all of them, as before it. */
export function claudePaneBuiltins(subagents?: SubagentPolicy): readonly string[] {
  return subagents && !subagents.enabled ? CLAUDE_PANE_BUILTINS.filter((tool) => tool !== "Agent") : CLAUDE_PANE_BUILTINS;
}

/** The pinned CLI's (2.1.355) own bounds on its sub-agents, from the setting: how deep they nest
 *  (CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH, the CLI's default 3; at the bound an Agent call is refused with "Subagent nesting
 *  limit reached") and how many run at once (CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS, its default 20; past it, "Concurrent
 *  subagent limit reached"). None when they are off (no Agent to call) or there is no setting. */
export function claudeSubagentEnv(subagents?: SubagentPolicy): Record<string, string> {
  return subagents?.enabled ? { CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: String(subagents.maxDepth), CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: String(subagents.maxThreads) } : {};
}

/** The `anthropic-beta` value the pinned CLI's terminal UI sends that its headless sessions never do. */
export const CLAUDE_PANE_BETA = "redact-thinking-2026-02-12";
/** The beta the pinned CLI's terminal UI (2.1.355) adds to its side requests that ask a structured answer (its
 *  `output_config.format`, which the policy already takes), recorded behind the run's proxy: admitted for this session
 *  alone, beside CLAUDE_PANE_BETA. */
export const CLAUDE_PANE_STRUCTURED_BETA = "structured-outputs-2025-12-15";

/** The name Claude Code gives an MCP server's tool: `mcp__<server>__<tool>`. */
export const claudeMcpToolName = (server: string, tool: string) => `mcp__${server}__${tool}`;

/** A conversation's id as Claude Code names its file (`<id>.jsonl`): what a resume may name. */
const SESSION_ID = /^[A-Za-z0-9-]{1,100}$/;

/** The shell prefix's program: this package's own, an entry of its packed bundle (pack-stage.mjs) that imports none of it,
 *  so the jail's read of its folder holds all of it. Nothing in src/ imports it, or the bundle would share its code. */
export const PANE_SH = servePath("dist/runner/pane-sh.js");

/** The CLI's own working directory on the runner, in its environment: pane-sh.ts's RUNNER_CWD_ENV, kept apart so the
 *  prefix's program imports nothing (a test holds the two equal). */
export const RUNNER_CWD_ENV = "AGENTRUN_PANE_RUNNER_CWD";

/** The most output tokens a pane's Claude Code asks for in one request (its CLAUDE_CODE_MAX_OUTPUT_TOKENS). The run's cap
 *  holds each request's output bound until the request is booked, and a request the CLI drops part way (an Esc) or whose
 *  stream ends with no usage is booked at up to that hold: the CLI's own bound (128000 for a model that thinks) let one Esc
 *  spend nearly all a capped run had left. */
export const CLAUDE_PANE_OUTPUT_TOKENS = 32_000;

/** Where a pane's Claude Code summarises its conversation (CLAUDE_CODE_AUTO_COMPACT_WINDOW): at 400K tokens, as the pinned
 *  CLI does by itself on a 1M model until a summary has nothing to summarise yet. It holds the number to the window it knows
 *  a Claude model by (200K for Haiku 4.5). The route's window does not serve: a gateway's catalog lists Claude at 128K. For
 *  a model it does not know, the pinned CLI assumes 1M: one that is not Claude is held to 200K. Never past the input where
 *  the model's price first rises (`cost.tiers`), which the CLI does not know. */
export function claudeCompactEnv(model: string, cost?: { tiers?: readonly { inputTokensAbove: number }[] }): Record<string, string> {
  const window = /^(?:anthropic\/)?claude-/.test(model) ? 400_000 : 200_000;
  return { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(Math.min(window, ...(cost?.tiers ?? []).map((tier) => tier.inputTokensAbove))) };
}

/** What the cap bounds the input of a pane's first turn request at (its bytes: no count on a route that is not
 *  Anthropic's own), beside the person's words and what the pane appends to Claude Code's system prompt (claudeTold): its
 *  own system prompt, its built-in tools (CLAUDE_PANE_BUILTINS), the tools of the pane's two MCP servers that every pane
 *  has (the session's file server's read, write and edit; the run's web_search and web_fetch), the context it wraps the
 *  words in, and the provider's tool prompt. Measured on CLI 2.1.286 as 45,340 for a working directory of 50 characters,
 *  a pane's being longer, and kept about 1% under that (the date and the system it names differ by machine); the pinned
 *  2.1.355 sends about 1,800 more: a floor of what the cap measures (cap-short.ts shareShortOf; a test on the pinned CLI holds it under the
 *  measure). */
export const CLAUDE_PANE_BASE_INPUT_BYTES = 44_900;

/** The title request Claude Code sends beside a first prompt, on the session's model (its small fast model is the
 *  route's): the input the cap bounds it at beside the person's words (measured on the pinned CLI as 4,022, kept a
 *  little under it). Its least output is its policy's for a request with no thinking. The turn's request waits for it
 *  to settle when the cap cannot hold both, so what it spends is spent before the turn's request is judged. */
export const CLAUDE_PANE_TITLE = { baseInputBytes: 3_900 } as const;

/** The output bound a pane's Claude Code is started with: CLAUDE_CODE_MAX_OUTPUT_TOKENS
 *  as the server's environment sets it where it is a whole number below the pane's own, else the pane's. */
export function claudePaneOutputTokens(env: NodeJS.ProcessEnv): number {
  const set = env.CLAUDE_CODE_MAX_OUTPUT_TOKENS?.trim();
  const tokens = set && /^\d+$/.test(set) ? Number(set) : Number.NaN;
  return Number.isSafeInteger(tokens) && tokens >= 1 && tokens < CLAUDE_PANE_OUTPUT_TOKENS ? tokens : CLAUDE_PANE_OUTPUT_TOKENS;
}

export type ClaudeAttachOptions = PtyPaneCommon & {
  /** The model's price tiers too: where its conversation is summarised (claudeCompactEnv). */
  readonly route: Pick<ModelRoute, "cost">;
  /** Claude Code's home (HOME): its conversations under claudeProjectFolder(cwd), kept by the caller. Its settings are
   *  written fresh here. Never removed here. */
  readonly home: string;
  /** Claude Code's working directory on the runner: an empty folder of the run's own (pane-drivers.ts claudeCwd), made here
   *  when missing. */
  readonly cwd: string;
  /** The conversation the journal's last piece grew (its id): the one a new terminal goes on with when no conversation
   *  has grown on this claim. */
  readonly latest?: string;
  /** The most output tokens a request asks for (claudePaneOutputTokens): CLAUDE_PANE_OUTPUT_TOKENS when not given. */
  readonly outputTokens?: number;
  /** The run's effort (low, medium, high): Claude Code's. */
  readonly effort?: string;
  /** What the model is told beside Claude Code's own system prompt (the agent's repository, as found or made). */
  readonly instructions?: string;
  /** The pane's MCP server (pane-mcp.ts), its sandbox tools among its tools, and the agent's own MCP servers it serves
   *  (PaneMcp.servers), each under its name, behind the same token. */
  readonly mcp?: ClaudeMcp;
  readonly path?: string;
  /** The pinned CLI (the driver's prepare: harness-install.ts claudeCliOf, checked). */
  readonly binary: string;
  /** Whether Claude Code may start sub-agents (its Agent tool), and how many (pane-drivers.ts PaneCommon.subagents). Absent:
   *  Agent offered with the CLI's own bounds, as before the setting. */
  readonly subagents?: SubagentPolicy;
  /** For tests: the policy (else claude-agent's with the pane's tools). */
  readonly policy?: ProviderPolicy;
};

export type ClaudeAttach = PtyPane;

/** The pane's MCP server as Claude Code is given it, with the agent's own servers it serves. */
export type ClaudeMcp = { readonly name: string; readonly url: string; readonly token: string; readonly tools: readonly string[]; readonly timeoutSec?: number; readonly servers?: readonly { readonly name: string; readonly url: string; readonly tools: readonly string[] }[] };

/** Every MCP server Claude Code is given beside the session's `sandbox`: the pane's, then the agent's own, each with its
 *  URL and the tools it offers. */
export function claudeMcpServers(mcp: ClaudeMcp | undefined): { readonly name: string; readonly url: string; readonly tools: readonly string[] }[] {
  return mcp ? [{ name: mcp.name, url: mcp.url, tools: mcp.tools }, ...(mcp.servers ?? [])] : [];
}

/** The run's proxy policy for a Claude pane: claude-agent's, on the run's model, offering `offered` (claudeOffered), with
 *  the betas the pinned CLI's terminal UI adds beside its headless set. */
export async function claudePanePolicy(route: Pick<ClaudeAttachOptions["route"], "model" | "provider">, offered: readonly string[]): Promise<ProviderPolicy> {
  // CLAUDE_REFUSAL_CREDIT_BETA: refused, the CLI reads the 403 to its retry after a model's refusal as "Please run
  // /login". Its fallback to another model (`server-side-fallback-*`) stays refused.
  const { anthropicPolicy, CLAUDE_REFUSAL_CREDIT_BETA } = await import("@parcha/agentrun-harness-claude");
  // Broken tool calls are not counted here: a person sees them and can stop them, and nothing tells the proxy when they
  // write again (ModelProxy.message), so a count would refuse the rest of the session.
  const { brokenCalls: _, ...policy } = anthropicPolicy({ model: route.model, tools: [], builtins: [...offered], ...(route.provider.auth ? { auth: route.provider.auth } : {}), betas: [CLAUDE_PANE_BETA, CLAUDE_PANE_STRUCTURED_BETA, CLAUDE_REFUSAL_CREDIT_BETA] });
  return policy;
}

/** What claude-agent's policy offers a pane's model: the built-ins it keeps, the sandbox tools, and every tool of each
 *  MCP server it is given, by Claude Code's names for them. */
export function claudeOffered(sandboxTools: readonly string[], sandboxName: string, mcp: ClaudeMcp | undefined, builtins: readonly string[] = CLAUDE_PANE_BUILTINS): string[] {
  return [
    ...builtins,
    ...sandboxTools.map((tool) => claudeMcpToolName(sandboxName, tool)),
    ...claudeMcpServers(mcp).flatMap((server) => server.tools.map((tool) => claudeMcpToolName(server.name, tool))),
  ];
}

/** Claude Code's --mcp-config: the session's sandbox server on its own token, and each of claudeMcpServers on the pane's. */
export function claudeMcpConfig(sandbox: { readonly name: string; readonly url: string; readonly token: string }, mcp: ClaudeMcp | undefined): { mcpServers: Record<string, { type: "http"; url: string; headers: { Authorization: string } }> } {
  const server = (url: string, token: string) => ({ type: "http" as const, url, headers: { Authorization: `Bearer ${token}` } });
  return { mcpServers: Object.fromEntries([[sandbox.name, server(sandbox.url, sandbox.token)], ...claudeMcpServers(mcp).map((one) => [one.name, server(one.url, mcp!.token)])]) };
}

/** The folder of the shell prefix's program (the `pane-sh` its configure writes): beside the pane's private folder, in
 *  the claim's own (gone with it), and beneath none of the folders the CLI may write, which are never executable where
 *  the jail holds. The jail lets the CLI read and execute it (claudeJailed). */
export const claudeBinOf = (dir: string) => join(dirname(dir), "pane-bin");

/** What the CLI reads beside its install where the pane's jail holds: the system's programs and libraries (the CLI is a
 *  dynamically linked binary, its Bash runs the system's shell), never /etc or a home; /proc only under tier A
 *  (pty-pane.ts ptyIsolation). */
const CLAUDE_SYSTEM_READ = ["/usr/bin", "/usr/lib", "/usr/lib64"] as const;

/** What the pane's jail lets Claude Code reach: its install, the system's programs and libraries, node, the shell
 *  prefix's program (claudeBinOf) and its script's folder (pane-sh.js); its home and its working directory to write; the
 *  pane's MCP server's port. */
export function claudeJailed(opts: Pick<ClaudeAttachOptions, "binary" | "home" | "cwd" | "dir" | "path" | "mcp" | "paneSlot">): PtyPaneJailed {
  // On Debian bash reads this file before starting the shell bridge.
  const shellRead = opts.paneSlot ? [] : [dirname(PANE_SH)];
  if (opts.paneSlot && lstatSync("/etc/bash.bashrc", { throwIfNoEntry: false })?.isFile()) shellRead.push("/etc/bash.bashrc");
  return {
    probe: opts.binary,
    path: opts.path ?? "/usr/bin:/bin",
    read: [installOf(opts.binary), ...CLAUDE_SYSTEM_READ, installOf(process.execPath), ...shellRead, claudeBinOf(opts.dir)],
    // Bun, under it, aborts at its start without its own /proc/self/maps (glibc's stack bounds), statm and cgroup.
    proc: "Claude Code reads its own /proc/self at its start",
    write: [opts.home, opts.cwd],
    ...(opts.mcp ? { connect: [...new Set(claudeMcpServers(opts.mcp).map((server) => portOf(server.url)))] } : {}),
  };
}

/** A word for a POSIX shell: in single quotes, each one in it closed, escaped and opened again. */
const shellWord = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

/** The text a command runs after in the sandbox: a link at `cwd` to the workspace, made when nothing is there (its parent
 *  made first); quiet, whatever it finds. */
export function linkScript(cwd: string): string {
  if (cwd === BOX_CWD) return "";
  return `{ [ -e ${shellWord(cwd)} ] || { mkdir -p ${shellWord(dirname(cwd))} && ln -s ${BOX_CWD} ${shellWord(cwd)}; }; } >/dev/null 2>&1; `;
}

/** An Anthropic model under another name: OpenRouter's "anthropic/claude-opus-5.5", or a dot for the minor version. */
const ANTHROPIC_MODEL_NAME = /^(?:anthropic\/)?(claude-[a-z]+-\d+(?:\.\d+)?)$/;

/** Claude Code's own id for `model`, mapped to it (its `modelOverrides` setting), when the pane's route names it otherwise.
 *  The pinned CLI matches the id it is given against its own ids: "anthropic/claude-opus-5.5" stops at "claude-opus-5" (the
 *  dot), so it shows Opus 5 and runs Opus 5's defaults (effort high, where 5.5's is medium). Mapped, it takes the model for
 *  its own id and still sends the route's id, which the route prices and translates by. */
export function claudeModelOverrides(model: string | undefined): Record<string, string> | undefined {
  const named = model === undefined ? null : ANTHROPIC_MODEL_NAME.exec(model);
  if (!named || model === undefined) return undefined;
  const own = named[1]!.replaceAll(".", "-");
  return own === model ? undefined : { [own]: model };
}

/** Claude Code's settings and state in its home: onboarding done, the working directory trusted, Bash and the pane's MCP
 *  tools allowed (each runs in the sandbox, or on the server), the model it is given known by its own id, and nothing that
 *  would update or report. */
export async function claudeHomeFiles(home: string, cwd: string, mcpNames: readonly string[], model?: string): Promise<void> {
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
  const overrides = claudeModelOverrides(model);
  const settings = { permissions: { allow: ["Bash", ...mcpNames.map((name) => `mcp__${name}`)], defaultMode: "acceptEdits" }, autoUpdates: false, includeCoAuthoredBy: false, ...(overrides ? { modelOverrides: overrides } : {}) };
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

/** What Claude Code is told beside its own system prompt (--append-system-prompt-file): its working directory on the
 *  runner is the agent's workspace, the same files at /workspace in the sandbox; the system its own prompt describes is
 *  the runner's (runnerMachineNote); then the agent's words. */
export function claudeTold(cwd: string, instructions?: string): string {
  return [
    `Your working directory, ${cwd}, is the agent's workspace: every command you run and every file you read or write is in the agent's sandbox, where the same files are at ${BOX_CWD} (and at ${cwd}).`,
    runnerMachineNote("Claude Code"),
    ...(instructions ? [instructions] : []),
  ].join("\n\n");
}

/** Starts the pane's Claude Code on a PTY pane (pty-pane.ts): its parts up, then Claude Code's home and the program each
 *  terminal runs. No terminal runs until a person attaches; no sandbox is made until a command needs one. A failure at any
 *  step leaves nothing running and throws. */
export async function startClaudeAttach(opts: ClaudeAttachOptions): Promise<ClaudeAttach> {
  const startedAt = Date.now();
  await mkdir(opts.cwd, { recursive: true, mode: 0o700 });
  // The shell prefix: one program, which Claude Code's shell runs before each command (its whole text as one argument),
  // in claudeBinOf's folder: the jail lets the CLI read and execute it, never a folder it may write (the private one
  // too). Made before the pane starts, since the jail's probe opens every path it is given. Not secret (two paths), so
  // readable to a pane of another user; gone with the claim's folder.
  const bin = claudeBinOf(opts.dir);
  if ([opts.home, opts.cwd, opts.dir].some((write) => bin === write || bin.startsWith(`${write}/`))) throw new Error(`The shell prefix's folder ${bin} is beneath one the CLI may write.`);
  await mkdir(bin, { recursive: true, mode: 0o755 });
  const prefix = join(bin, "pane-sh");
  // As for agy, a standalone module needs no access to parent package manifests.
  const bridgeModule = opts.paneSlot ? join(bin, "pane-sh.mjs") : PANE_SH;
  if (opts.paneSlot) await copyFile(PANE_SH, bridgeModule);
  await writeFile(prefix, `#!/bin/sh\nexec ${shellWord(process.execPath)} ${shellWord(bridgeModule)} "$@"\n`, { mode: 0o755 });
  const link = linkScript(opts.cwd);
  const { startPtyPane, SANDBOX_MCP } = await import("./pty-pane.js");
  return startPtyPane({
    ...opts,
    cli: CLAUDE_CLI,
    tag: "claude-attach",
    cwd: opts.cwd,
    jailed: claudeJailed(opts),
    ...(link ? { command: (command: string) => `${link}${command}` } : {}),
    policy: async (sandboxTools) => {
      if (opts.policy) return opts.policy;
      return claudePanePolicy(opts.route, claudeOffered(sandboxTools, SANDBOX_MCP, opts.mcp, claudePaneBuiltins(opts.subagents)));
    },
    configure: async ({ bridge, sandbox, proxy }) => {
      await claudeHomeFiles(opts.home, opts.cwd, [sandbox.name, ...claudeMcpServers(opts.mcp).map((server) => server.name)], opts.route.model);
      const conversations = join(opts.home, claudeProjectFolder(opts.cwd));
      await mkdir(conversations, { recursive: true, mode: 0o700 });
      // The MCP config, the servers' tokens in it: a file of the private folder (0700), readable by this user alone.
      const mcpConfig = join(opts.dir, "mcp.json");
      await writeFile(mcpConfig, JSON.stringify(claudeMcpConfig(sandbox, opts.mcp)), { mode: 0o600 });
      const instructions = join(opts.dir, "instructions.md");
      await writeFile(instructions, claudeTold(opts.cwd, opts.instructions), { mode: 0o600 });

      const env: Record<string, string> = {
        PATH: opts.path ?? "/usr/bin:/bin",
        HOME: opts.home,
        LANG: "C.UTF-8",
        SHELL: "/bin/bash",
        // The sandbox's /tmp too: Claude Code writes a command's working directory to a file of its TMPDIR, in the command.
        TMPDIR: "/tmp",
        // Claude's own scratch files stay in its writable home. Commands still use the sandbox's /tmp.
        ...(opts.paneSlot ? { CLAUDE_CODE_TMPDIR: opts.home } : {}),
        ANTHROPIC_BASE_URL: proxy.url,
        ANTHROPIC_AUTH_TOKEN: proxy.key,
        ANTHROPIC_MODEL: opts.route.model,
        ANTHROPIC_SMALL_FAST_MODEL: opts.route.model,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: opts.route.model,
        ANTHROPIC_DEFAULT_SONNET_MODEL: opts.route.model,
        ANTHROPIC_DEFAULT_OPUS_MODEL: opts.route.model,
        CLAUDE_CODE_SUBAGENT_MODEL: opts.route.model,
        ...claudeSubagentEnv(opts.subagents),
        CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(opts.outputTokens ?? CLAUDE_PANE_OUTPUT_TOKENS),
        ...claudeCompactEnv(opts.route.model, opts.route.cost),
        // Each on by default in the pinned CLI: thinking told as progress updates (this pane shows none), an MCP call run as
        // a task of its own, and the shell's start-up files run before a command is approved.
        CLAUDE_CODE_THINKING_DISPLAY_UPDATES: "0",
        CLAUDE_CODE_DISABLE_MCP_TASKS: "1",
        CLAUDE_CODE_DISABLE_SHELL_HEAD_START: "1",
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
        "--tools", claudePaneBuiltins(opts.subagents).join(","),
        "--permission-mode", "acceptEdits",
        "--model", opts.route.model,
        ...(opts.effort ? ["--effort", opts.effort] : []),
        "--append-system-prompt-file", instructions,
      ];
      return async (ask: PtyAsk): Promise<PtyProgram> => {
        let resume: string[] = [];
        if (ask.resume && SESSION_ID.test(ask.resume)) resume = ["--resume", ask.resume];
        else if (ask.pick) resume = ["--resume"];
        else if (ask.continue) {
          const id = await latestConversation(conversations, startedAt, opts.latest);
          if (id) resume = ["--resume", id];
        }
        return { file: opts.binary, args: [...base, ...resume], cwd: opts.cwd, env };
      };
    },
  });
}
