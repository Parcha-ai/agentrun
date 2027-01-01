// EXPERIMENTAL (AGENTRUN_EXPERIMENTAL_CODEX_TUI=1, a run started with `pane: "agy"`, pane-loop.ts): a pane's live agy
// (Antigravity's CLI), for a person's terminal (`agentrun agy`) to attach to through the server (agent-attach.ts).
//
// As Claude Code's (claude-attach.ts), agy's terminal UI is the CLI: the pinned build the agy harness pins (AGY_PIN, its
// sha256 checked), whole on the runner, under a pseudo-terminal of the pane's terminal host (pty-host.ts), its parts a PTY
// pane's (pty-pane.ts). Each conversation is a terminal of the host, its CLI process.
//
// Three places, as every pane: the loop (agy) here; every command and file in the agent's sandbox, never here; the web
// and the run's MCP tools on the server. agy runs a custom agent of the session's own (`pane`, in its working directory's
// .agents/agents/pane.md) with agy's default prompt sections and built-in tools excluded (`excludeDefaultComponents`):
// it offers the model none of its own tools that read or run anything here. Its tools are MCP servers', each tool
// declared to the model up front (`tools.<name>.eager`, as `mcp_<server>_<tool>`): the session's own file server
// (pty-pane.ts SANDBOX_MCP; pane-mcp.ts: pi's read, write and edit, and bash, each run in the sandbox through the session's
// tool bridge), the pane's `agentrun` server (the server's web_search and web_fetch, push_branch, open_pull_request), and
// each of the agent's own MCP servers the pane serves (its granted tools, behind the pane's token). Each server is named
// twice: in agy's own MCP config in its home (.gemini/config/mcp_config.json), which agy connects at its start, and in
// the agent file, whose entry of the same name declares its tools eager. agy's terminal UI connects an agent file's own
// servers only when the first message is sent, and that turn's tools are fixed before they answer: the first turn of
// every agy process would offer none. Both files hold the claim's tokens (0600), sent as each request's bearer token.
//
// Its model requests go through the run's model proxy, under agy's Gemini policy (the ACP package's geminiPolicy): only
// those two servers' tools are offered, function calling is off when none is left, and the side models agy names (its
// title model, which its tool rater also takes its first look on, and the rater's own) are sent on the session's own
// model and booked on the run. agy holds the proxy's key, never a provider's. Every other request it would make (updates, telemetry) is pointed at a closed port. Its `!` lines run in
// $SHELL: the pane's sandbox shell (pane-sh.ts), so they run in the sandbox, never here.
//
// The language server resolves localhost through /etc/hosts and uses two loopback listeners. The jail supplies
// those listeners without granting the CLI permission to bind its own sockets (AGY_LISTENS).
//
// Its working directory on the runner is a folder of the run's own (`cwd`, the same at every claim of the run: agy keys
// its last conversation by it), private to this user (0700). The agent file there and the MCP config in agy's home are
// written at the start and removed at the stop. The sandbox gets a link at that path to /workspace before each command,
// so a path under it names the same files there.
import type { CapCut } from "@parcha/agentrun-kernel";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { CapRefusalSaid, ProviderPolicy } from "@parcha/agentrun-kernel/host";
import { CAP_REFUSAL_CODE, NO_SUM_REFUSAL, money, SPEND_CAP_REACHED } from "@parcha/agentrun-kernel/kernel/cap";
import { AGY_CLI } from "../attach-clis.js";
import { claudeBinOf, PANE_SH, RUNNER_CWD_ENV } from "./claude-attach.js";
import { linkScript } from "../workspace/folder-link.js";
import { BOX_CWD } from "./codex-attach.js";
import { installOf, portOf } from "./pane-jail.js";
import type { PtyAsk, PtyProgram } from "./pty-host.js";
import { type PtyPane, type PtyPaneCommon, type PtyPaneJailed, runnerMachineNote } from "./pty-pane.js";

/** The custom agent the pane's agy runs (`--agent`). */
export const AGY_PANE_AGENT = "pane";

/** The level agy runs each model at: its model ids are `<model>-<level>` (the ACP package's AGY_LEVEL). */
export const AGY_PANE_LEVEL = "high";

/** agy's settings folder in its home. */
export const AGY_SETTINGS_DIR = join(".gemini", "antigravity-cli");
/** What the cap bounds the input of agy's first turn request in a pane at, beside the person's words (its system
 *  prompt, the pane's instructions without the agent's own, its tools with the sandbox's, the metadata it wraps the
 *  words in, and the provider's tool prompt): measured on its pinned build (1.5.14) as 7,712 for a working directory
 *  of 40 characters, a pane's being longer (its run id twice), and kept a little under that, a floor of what the cap
 *  measures (cap-short.ts shareShortOf; a test on the pinned binary holds it under the measure). */
export const AGY_PANE_BASE_INPUT_TOKENS = 7_500;
/** agy's title request, which it sends with the first prompt of a conversation beside its turn: the cap's bound for its
 *  input beside the person's words (the title generator's prompt: 845 measured on the pinned build, kept under it), and
 *  its thinking level, at whose least output it is held (proxy.ts sideShareOf). */
export const AGY_TITLE = { baseInputTokens: 800, thinkingLevel: "LOW" } as const;

/** agy's own MCP config in its home. */
export const AGY_MCP_CONFIG = join(".gemini", "config", "mcp_config.json");

/** A conversation's id as agy names it (its conversations/<id>.db): what a resume may name. */
const CONVERSATION_ID = /^[A-Za-z0-9-]{1,100}$/;

/** A port nothing listens on: agy's own requests off this machine (updates, telemetry) go to it and fail at once. */
const NOWHERE = "http://127.0.0.1:9";

export type AgyAttachOptions = PtyPaneCommon & {
  /** agy's home (HOME): its conversations under .gemini/antigravity-cli, kept by the caller. Its settings are written fresh
   *  here. Never removed here. */
  readonly home: string;
  /** agy's working directory on the runner: a folder of the run's own, made here (0700) when missing. */
  readonly cwd: string;
  /** The run's effort (low, medium, high): agy's. */
  readonly effort?: string;
  /** What the model is told (the agent's repository, as found or made). */
  readonly instructions?: string;
  /** The pane's MCP server (pane-mcp.ts), and the agent's own MCP servers it serves behind the same token, each under its
   *  name (PaneMcp.servers): the tools the agent was granted. */
  readonly mcp?: AgyMcp;
  readonly path?: string;
  /** The pinned agy binary (the driver's prepare: harness-agy.ts, checked). */
  readonly binary: string;
  /** For tests: the policy (else agy's Gemini policy with the pane's tools). */
  readonly policy?: ProviderPolicy;
};

export type AgyAttach = PtyPane;

/** agy resolves localhost at startup. Its dynamically linked binary and sandbox shell also need system libraries
 *  and programs. Keep the hosts file as the only read under /etc. */
const AGY_SYSTEM_READ = ["/etc/hosts", "/usr/bin", "/usr/lib", "/usr/lib64"] as const;

/** How many listening sockets agy makes at its start: its language server binds 127.0.0.1 port 0 twice and reads each
 *  port back (the pinned 1.5.14). Under the jail they are the jail's (`--listen`), which nothing can connect
 *  to: nothing does in a pane's session, agy included. */
export const AGY_LISTENS = 2;

/** What the pane's jail lets agy reach (its install, the system's programs and libraries, node, the sandbox
 *  shell and its standalone module (claudeBinOf); its home and its working directory to write; the pane's MCP
 *  server's port), and its listening sockets. Its version answers with no /proc, so it never asks for it. */
export function agyJailed(opts: Pick<AgyAttachOptions, "binary" | "home" | "cwd" | "dir" | "path" | "mcp">): PtyPaneJailed {
  return {
    probe: opts.binary,
    path: opts.path ?? "/usr/bin:/bin",
    read: [installOf(opts.binary), ...AGY_SYSTEM_READ, installOf(process.execPath), claudeBinOf(opts.dir)],
    listens: AGY_LISTENS,
    write: [opts.home, opts.cwd],
    ...(opts.mcp ? { connect: [portOf(opts.mcp.url)] } : {}),
  };
}

/** A word for a POSIX shell: in single quotes, each one in it closed, escaped and opened again. */
const shellWord = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

/** A YAML scalar: a JSON string, which YAML reads as the same string. */
const scalar = (text: string) => JSON.stringify(text);

/** An MCP server as the agent file names it: its URL, its bearer token, its tools declared up front, its time limit. */
export type AgyServer = { readonly name: string; readonly url: string; readonly token: string; readonly tools: readonly string[]; readonly timeoutSec?: number };

/** The pane's MCP server as agy is given it, with the agent's own servers it serves (pane-drivers.ts claudeMcpOf). */
export type AgyMcp = { readonly name: string; readonly url: string; readonly token: string; readonly tools: readonly string[]; readonly timeoutSec?: number; readonly servers?: readonly { readonly name: string; readonly url: string; readonly tools: readonly string[] }[] };

/** What agy is told in its agent file: a coding agent at a terminal; its working directory on the runner is the agent's
 *  workspace, the same files at /workspace in the sandbox, its tools the sandbox's and the server's; the system it was
 *  told of is the runner's (runnerMachineNote); then the agent's words. */
export function agyTold(cwd: string, sandboxName: string, mcp: { readonly name?: string; readonly servers?: readonly { readonly name: string }[] } | undefined, instructions?: string): string {
  return [
    "You are a coding agent in a terminal, working on the agent's workspace with the person at the keyboard.",
    `Your working directory, ${cwd}, is the agent's workspace: every command you run and every file you read or write is in the agent's sandbox, where the same files are at ${BOX_CWD} (and at ${cwd}). Use the ${sandboxName} tools for files and commands; the ${mcp?.name ?? "agentrun"} tools search and fetch the web, and push a branch or open a pull request.${mcp?.servers?.length ? ` The agent's own tools are on ${mcp.servers.map((server) => server.name).join(", ")}.` : ""}`,
    runnerMachineNote("agy"),
    ...(instructions ? [instructions] : []),
  ].join("\n\n");
}

/** Every MCP server agy connects, in its MCP config and its agent file: the session's file server on its own token, the
 *  pane's server, and each of the agent's own servers on the pane's token (each served at its own URL), with its time
 *  limit. */
export function agyServersOf(files: { readonly name: string; readonly url: string; readonly token: string; readonly tools: readonly string[] }, mcp: AgyMcp | undefined): AgyServer[] {
  const limit = mcp?.timeoutSec ? { timeoutSec: mcp.timeoutSec } : {};
  return [
    { name: files.name, url: files.url, token: files.token, tools: files.tools },
    ...(mcp ? [{ name: mcp.name, url: mcp.url, token: mcp.token, tools: mcp.tools, ...limit }] : []),
    ...(mcp?.servers ?? []).map((server) => ({ name: server.name, url: server.url, token: mcp!.token, tools: server.tools, ...limit })),
  ];
}

/** What an agy pane's person reads in place of the model's answer when the run's spend cap refuses their prompt: the
 *  cap's own words (what the run spent of its cap, what the step needs, the cap that sends it) without their code, and,
 *  when it names a raise in server dollars, the command that raises the cap to that figure. agy shows any error only inside its own frame
 *  ("Error 400, Message: …, Status: …, Details: []"). */
export function agyCapWords(runId: string, refusal: CapRefusalSaid): string {
  const words = refusal.message.startsWith(CAP_REFUSAL_CODE) ? refusal.message.slice(CAP_REFUSAL_CODE.length) : refusal.message.startsWith(`${SPEND_CAP_REACHED}: `) ? refusal.message.slice(SPEND_CAP_REACHED.length + 2) : refusal.message;
  const raise = refusal.figures && !refusal.hostAmounts && words !== NO_SUM_REFUSAL ? `\n\nTo raise it, run \`agentrun runs raise-cap ${runId} --max-cost-usd ${refusal.figures.leastCapUsd.toFixed(2)}\`, then send your prompt again.` : "";
  return `agentrun: ${words}${raise}`;
}

/** What an agy pane's person reads at the end of an answer the run's spend cap cut (the output it was sent with, all the
 *  cap left, ran out): where the cap stopped it, and the cap that gives the same step twice that output (kernel/cap
 *  port.ts shareRaiseUsd: the step at twice its cut, beside what the run has spent and holds), with the command that
 *  raises it. agy itself would discard the answer, ask again four times, and show "Output retries exhausted". */
export function agyCapCutWords(runId: string, cut: CapCut, outputTokens: number | undefined): string {
  const at = outputTokens !== undefined && Number.isSafeInteger(outputTokens) && outputTokens > 0 ? ` at ${outputTokens.toLocaleString("en-US")} tokens` : "";
  const raise = cut.raiseToUsd.toFixed(2);
  if (cut.limit === "turn") return `agentrun: the turn's ${money(cut.capUsd)} limit stopped the model${at}. Send a message with a turn limit of at least $${raise} to finish this step.`;
  return `agentrun: the run's ${money(cut.capUsd)} cap stopped the model${at}, before it finished this step. To finish this step, raise the cap to at least $${raise}.\n\nTo raise it, run \`agentrun runs raise-cap ${runId} --max-cost-usd ${raise}\`, then ask again.`;
}

/** The tools agy's Gemini policy lets the model be offered, by server: the session's file server's, the pane's and each
 *  of the agent's own servers' (its granted tools). */
export function agyPolicyServers(filesName: string, filesTools: readonly string[], mcp: AgyMcp | undefined): Record<string, readonly string[]> {
  return { [filesName]: filesTools, ...(mcp ? { [mcp.name]: mcp.tools } : {}), ...Object.fromEntries((mcp?.servers ?? []).map((server) => [server.name, server.tools])) };
}

/** The custom agent's file: agy's defaults excluded, the servers of agy's own MCP config inherited (agyMcpConfig: these
 *  same servers, connected at agy's start), each of their tools eager, and `body` its whole prompt. */
export function agyAgentFile(servers: readonly AgyServer[], body: string): string {
  const lines = [
    "---",
    `name: ${AGY_PANE_AGENT}`,
    "description: An AgentRun pane's agent; its every tool runs in the agent's sandbox or on the AgentRun server.",
    "mainAgent: true",
    "excludeDefaultComponents: true",
    "inheritMcp: true",
    "mcpServers:",
  ];
  for (const server of servers) {
    lines.push(`  - name: ${scalar(server.name)}`, `    url: ${scalar(server.url)}`, "    headers:", `      Authorization: ${scalar(`Bearer ${server.token}`)}`);
    if (server.timeoutSec) lines.push(`    timeoutSeconds: ${server.timeoutSec}`);
    if (server.tools.length) {
      lines.push("    tools:");
      for (const tool of server.tools) lines.push(`      ${scalar(tool)}:`, "        eager: true");
    }
  }
  lines.push("---", `# ${AGY_PANE_AGENT}`, body.trim(), "");
  return lines.join("\n");
}

/** agy's own MCP config (its home's .gemini/config/mcp_config.json): the servers agy connects at its start. */
export function agyMcpConfig(servers: readonly AgyServer[]): string {
  const mcpServers = Object.fromEntries(servers.map((server) => [server.name, { serverUrl: server.url, headers: { Authorization: `Bearer ${server.token}` } }]));
  return JSON.stringify({ mcpServers }, null, 2);
}

/** agy's settings: Gemini's API (the proxy), the working directory trusted, its tool calls run without asking (each runs in
 *  the sandbox or on the server). */
export async function agyHomeFiles(home: string, cwd: string): Promise<void> {
  const dir = join(home, AGY_SETTINGS_DIR);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const settings = { modelProvider: "gemini", trustedWorkspaces: [cwd], toolPermission: "always-proceed" };
  await writeFile(join(dir, "settings.json"), JSON.stringify(settings, null, 2), { mode: 0o600 });
  // Its first-run screens (a sign-in, a colour scheme) are a desktop's: the pane's model is the run's, its look the person's
  // terminal's.
  await mkdir(join(dir, "cache"), { recursive: true, mode: 0o700 });
  const onboarded = { consumerOnboardingComplete: true, enterpriseOnboardingComplete: true, onboardingComplete: true };
  await writeFile(join(dir, "cache", "onboarding.json"), JSON.stringify(onboarded, null, 2), { mode: 0o600 });
}

/** The conversation agy last had in `cwd` (its cache/last_conversations.json, keyed by working directory), when its
 *  conversation file is there. */
export async function agyLastConversation(home: string, cwd: string): Promise<string | undefined> {
  const dir = join(home, AGY_SETTINGS_DIR);
  try {
    const lasts = JSON.parse(await readFile(join(dir, "cache", "last_conversations.json"), "utf8")) as Record<string, unknown>;
    // The folder as agy saved it, else the run's folder under another runner's data (a parked run woken on a runner with
    // its own --data): the same run's folder by its last segment, the run's id (pane-drivers.ts agyCwd). The home is the
    // run's alone, restored from its journal, so no other run's folder is in it.
    const moved = Object.keys(lasts).reverse().find((saved) => saved !== cwd && basename(saved) === basename(cwd));
    const last = lasts[cwd] ?? (moved === undefined ? undefined : lasts[moved]);
    if (typeof last !== "string" || !CONVERSATION_ID.test(last)) return undefined;
    await stat(join(dir, "conversations", `${last}.db`));
    return last;
  } catch {
    return undefined;
  }
}

/** The words agy's flags take for each ask: `--conversation ID` resumes one, and goes on with `last` (agyLastConversation)
 *  when the ask is to continue; none when there is no last. agy has no flag for its picker: a pick opens a new
 *  conversation, where its `/resume` command lists the others. */
export function agyResumeArgs(ask: PtyAsk, last?: string): string[] {
  if (ask.resume && CONVERSATION_ID.test(ask.resume)) return ["--conversation", ask.resume];
  if (ask.continue && last && CONVERSATION_ID.test(last)) return ["--conversation", last];
  return [];
}

/** Starts the pane's agy on a PTY pane (pty-pane.ts): its parts up, then agy's home, its agent file and the program each
 *  terminal runs. No terminal runs until a person attaches; no sandbox is made until a tool needs one. A failure at any
 *  step leaves nothing running and throws. */
export async function startAgyAttach(opts: AgyAttachOptions): Promise<AgyAttach> {
  await mkdir(opts.cwd, { recursive: true, mode: 0o700 });
  // agy's `!` lines run in $SHELL (`$SHELL -c <line>`): the sandbox's shell (pane-sh.ts), never the runner's. Its
  // program sits in claudeBinOf's folder, as Claude's does: beneath no folder the CLI may write (the jail never
  // executes beneath a write path). Made before the pane starts, since a jail's probe opens
  // every path it is given. Not secret (two paths); gone with the claim's folder.
  const bin = claudeBinOf(opts.dir);
  if ([opts.home, opts.cwd, opts.dir].some((write) => bin === write || bin.startsWith(`${write}/`))) throw new Error(`The sandbox shell's folder ${bin} is beneath one the CLI may write.`);
  await mkdir(bin, { recursive: true, mode: 0o755 });
  const shell = join(bin, "pane-sh");
  // An explicit module extension lets Node run this standalone bridge without searching parent manifests.
  const bridgeModule = join(bin, "pane-sh.mjs");
  await writeFile(bridgeModule, await readFile(PANE_SH), { mode: 0o644 });
  await writeFile(shell, `#!/bin/sh\nexec ${shellWord(process.execPath)} ${shellWord(bridgeModule)} "$@"\n`, { mode: 0o755 });
  const agentFile = join(opts.cwd, ".agents", "agents", `${AGY_PANE_AGENT}.md`);
  const mcpConfig = join(opts.home, AGY_MCP_CONFIG);
  const link = linkScript(opts.cwd);
  const { startPtyPane, SANDBOX_MCP } = await import("./pty-pane.js");
  const acp = await import("@parcha/agentrun-harness-acp");
  // A reply the person cuts off (Esc) is one agy drops from its conversation: the proxy keeps it and puts it back.
  const replies = acp.interruptedReplies();
  const pane = await startPtyPane({
    ...opts,
    route: { ...opts.route, fetch: replies.fetch(opts.route.fetch) },
    cli: AGY_CLI,
    tag: "agy-attach",
    cwd: opts.cwd,
    bash: true,
    jailed: agyJailed(opts),
    ...(link ? { command: (command: string) => `${link}${command}` } : {}),
    policy: (sandboxTools) =>
      opts.policy ??
      acp.geminiPolicy({
        model: opts.route.model,
        tools: [],
        servers: agyPolicyServers(SANDBOX_MCP, sandboxTools, opts.mcp),
        // Its side models, sent on the session's model and booked: its tool rater takes its first look at each tool call on
        // AGY_SIDE_MODEL (its title model too) and escalates to AGY_RATER_MODEL. Refused, every tool call waits on the
        // rater and the turn stalls.
        sideModels: [acp.AGY_SIDE_MODEL, acp.AGY_RATER_MODEL],
        replies,
        // A prompt the run's cap refuses is answered in plain words on the person's screen, never in agy's error frame.
        capWords: (refusal) => agyCapWords(opts.runId, refusal),
        // An answer the cap cut ends clean in the cap's words: agy would discard it and ask again, four times, each paid.
        capCutWords: (cut, outputTokens) => agyCapCutWords(opts.runId, cut, outputTokens),
        ...(opts.route.provider.auth === "x-api-key" ? { auth: "x-goog-api-key" as const } : {}),
      }),
    configure: async ({ bridge, sandbox, proxy }) => {
      await agyHomeFiles(opts.home, opts.cwd);
      // Each slot has a fresh working directory. Keep a single pointer for
      // this run so a later wake cannot select a previous claim's conversation.
      if (opts.paneSlot) {
        const last = await agyLastConversation(opts.home, opts.cwd);
        if (last) await writeFile(join(opts.home, AGY_SETTINGS_DIR, "cache", "last_conversations.json"), JSON.stringify({ [opts.cwd]: last }), { mode: 0o600 });
      }
      const told = agyTold(opts.cwd, sandbox.name, opts.mcp, opts.instructions);
      const servers = agyServersOf(sandbox, opts.mcp);
      await mkdir(join(opts.cwd, ".agents", "agents"), { recursive: true, mode: 0o700 });
      await writeFile(agentFile, agyAgentFile(servers, told), { mode: 0o600 });
      await mkdir(join(opts.home, ".gemini", "config"), { recursive: true, mode: 0o700 });
      await writeFile(mcpConfig, agyMcpConfig(servers), { mode: 0o600 });

      const env: Record<string, string> = {
        PATH: opts.path ?? "/usr/bin:/bin",
        HOME: opts.home,
        LANG: "C.UTF-8",
        SHELL: shell,
        // Its own temporary files on the runner: the claim's private folder, never the runner's /tmp.
        TMPDIR: opts.dir,
        [RUNNER_CWD_ENV]: opts.cwd,
        ...bridge.env,
        GEMINI_API_KEY: proxy.key,
        GOOGLE_GEMINI_BASE_URL: proxy.url,
        // agy reads only "true" here: "1" leaves its updater on, which replaces its own binary in place.
        AGY_CLI_DISABLE_AUTO_UPDATE: "true",
        HTTPS_PROXY: NOWHERE,
        HTTP_PROXY: NOWHERE,
        NO_PROXY: "127.0.0.1,localhost",
      };
      const base = ["--model", `${opts.route.model}-${AGY_PANE_LEVEL}`, ...(opts.effort ? ["--effort", opts.effort] : [])];
      return async (ask: PtyAsk): Promise<PtyProgram> => {
        if (ask.continue && opts.paneSlot) await opts.paneSlot.share(join(opts.home, AGY_SETTINGS_DIR, "cache", "last_conversations.json"));
        const last = ask.continue ? await agyLastConversation(opts.home, opts.cwd) : undefined;
        const resume = agyResumeArgs(ask, last);
        // A resumed conversation keeps the agent it began with: agy ignores --agent there and prints a warning above its
        // first screen saying so.
        return { file: opts.binary, args: [...(resume.length ? [] : ["--agent", AGY_PANE_AGENT]), ...base, ...resume], cwd: opts.cwd, env };
      };
    },
  });
  return {
    ...pane,
    host: pane.host,
    ended: pane.ended,
    // The agent file and the MCP config hold this claim's tokens: gone with the session.
    stop: async () => {
      await pane.stop();
      if (opts.paneSlot) return; // The slot sweeps the whole home after the final snapshot.
      await rm(agentFile, { force: true }).catch(() => undefined);
      await rm(mcpConfig, { force: true }).catch(() => undefined);
    },
  };
}
