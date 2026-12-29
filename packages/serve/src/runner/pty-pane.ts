// EXPERIMENTAL (a pane whose CLI draws its own terminal UI on the runner: Claude Code, claude-attach.ts, and any CLI
// like it): what each such session is, whatever its CLI. A person's terminal attaches to the session's terminal host
// (pty-host.ts) through the server (agent-attach.ts); each conversation is a terminal of the host, its CLI's process,
// started when a person asks for it.
//
// Three places, as every pane: the CLI's loop here on the runner; every command and file in the agent's sandbox; the web
// and the run's MCP tools on the server. The session's own parts, in the order they start and the reverse they stop in:
//  - a private folder of the claim's (0700), removed at the stop;
//  - the sandbox (sharedBox), got when a tool first needs it, let go when nothing has worked on the session's clock for
//    its idle time, when its provider lost it, and at the stop;
//  - the tool bridge (pane-bridge.ts) on loopback behind its own token, which runs each command and file operation in it;
//  - the session's own MCP server of the sandbox's files (pane-mcp.ts, `sandbox`: pi's read, write and edit, and bash
//    when the CLI's own shell is off), over the same bridge;
//  - the run's model proxy (the kernel's startModelProxy) under the CLI's policy, which offers the model the CLI's tools
//    that read nothing here and these servers' alone; the CLI holds its key, never a provider's, and the proxy's peer
//    check takes the key from each terminal's CLI alone (the jail's child, where the jail runs it);
//  - the CLI's own setup (its home's files, its environment, the program each terminal runs: `configure`);
//  - the terminal host, and the session handed over in the store for the server's attach route.
// A failure at any step stops what started and throws.
//
// Each terminal's CLI runs in the pane's jail where it holds here (pane-jail.ts paneIsolation, asked once per session
// and logged as pane_isolation), as Codex's app-server does: the terminal is made outside it (node-pty, this process's),
// and the jail, started on it, keeps it for the CLI (the jail's terminal rule). The jail lets the CLI read what its
// `jailed` names, write its home, its working folder and the private folder, and connect to the session's ports alone.
// Only an owner-only server may run without the jail. Either way its environment is the names its setup gives
// alone: the terminal host adds nothing of the runner's.
import type { PaneCommon } from "./pane-drivers.js";
import type { PaneSlot } from "./run-child-host.js";
import type { PaneSecrets } from "../onepassword/pane-secrets.js";
import { randomBytes } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import type { ModelProxyHooks, ProviderPolicy } from "@parcha/agentrun-kernel/host";
import type { AttachHandover } from "../agent-attach.js";
import type { AttachCli } from "../attach-clis.js";
import { activityClock, type ActivityClock } from "./activity-clock.js";
import { BOX_IDLE_MS, type CodexBox, sharedBox } from "./codex-attach.js";
import type { ModelRoute } from "./model-route.js";
import { type PaneBridge, type PaneGithub, startPaneBridge } from "./pane-bridge.js";
import { streamMask } from "../onepassword/screen-mask.js";
import { checkPaneFiles, requiresPaneJail, holdNetwork, inJail, jailedProcessOf, PANE_JAIL, type PaneAccount, type PaneIsolation, paneIsolation, paneIsolationLine, paneJailArgs, portOf } from "./pane-jail.js";
import { type PtyAsk, type PtyHost, type PtyProgram, startPtyHost } from "./pty-host.js";
import { proxyLogLine } from "./proxy-log.js";

/** The session's own MCP server of the sandbox's files, as the CLI's MCP config names it: with an underscore, which no
 *  saved MCP server's name may have (tool-names.ts MCP_SERVER_NAME), so an agent's own server never takes its place. */
export const SANDBOX_MCP = "agentrun_files";

/** The terminal's own names a CLI's environment gets beside its setup's, as the terminal host gives them. */
const TERMINAL_ENV = { TERM: "xterm-256color", COLORTERM: "truecolor" } as const;

/** What a PTY pane's session takes whatever its CLI: where it runs, its sandbox, its model and its hand-over. */
export type PtyPaneCommon = {
  readonly serverFacts: PaneCommon["serverFacts"];
  readonly paneSlot?: PaneSlot;
  readonly runId: string;
  /** The keys the owner granted this run's agent, for a command that asks for them (pane-bridge.ts `secrets`). */
  readonly secrets?: PaneSecrets;
  /** The run's operator GitHub tokens, for each command the bridge runs (pane-bridge.ts `github`). */
  readonly github?: PaneGithub;
  /** The sandbox, got now, the agent's workspace at /workspace: asked when a tool needs one and the session has none.
   *  `lost` is told, with serve's words, when its provider is found to have lost it: the session lets it go then, so the
   *  next tool makes a new one. */
  readonly makeBox: (lost: (words: string) => void) => Promise<CodexBox>;
  /** A private folder of this claim's: the bridge's token, the CLI's MCP config and the like. Removed at the stop. */
  readonly dir: string;
  /** The run's model route: what its proxy forwards to (its provider's wire is the CLI's policy's to know). */
  readonly route: Pick<ModelRoute, "model" | "price" | "fetch"> & { readonly provider: Omit<ModelRoute["provider"], "api"> };
  readonly hooks: ModelProxyHooks;
  /** Told when the session's model proxy refuses a request of the CLI's before it is sent (its policy's refusal:
   *  ModelProxyOptions.onRefused), with the status and words the CLI is answered: the loop journals it, so the CLI's
   *  error for it reads as not sent and costing nothing (timeline MODEL_REQUEST_UNSENT). */
  readonly refused?: (refusal: { readonly status: number; readonly message: string }) => void;
  readonly live?: { readonly host: string; readonly bind: string };
  readonly hand: { put(handover: AttachHandover): Promise<boolean>; drop(): Promise<void> };
  /** The session's activity clock, shared with the caller's own uses (its model requests): a tool in the sandbox is
   *  work, a terminal connected an attach. Default: a clock of its own. */
  readonly clock?: ActivityClock;
  readonly boxIdleMs?: number;
  readonly redact?: (text: string) => string;
  readonly log?: (line: string) => void;
  /** For tests: the pane's jail program (else the image's, PANE_JAIL), and the terminal host's spawn. */
  readonly jail?: string;
  readonly spawn?: Parameters<typeof startPtyHost>[0]["spawn"];
};

/** The parts a CLI's setup is given: the bridge (its environment names it to a client), the sandbox MCP server, and the
 *  model proxy with the key the CLI sends it. */
/** What a terminal-UI pane's model is told of the machine its own prompt describes: the CLI's, on the runner, whose
 *  platform, OS version and working directory are not the sandbox's, where its commands and files are. */
export const runnerMachineNote = (cli: string) =>
  `The environment section of your system prompt (its platform, OS version and working directory) describes the machine that runs ${cli}, not the agent's sandbox: your commands and files are in the sandbox, which can be another system. Run \`uname -a\` in your shell when the sandbox's own matters.`;

export type PtyPaneParts = {
  readonly bridge: PaneBridge;
  readonly sandbox: { readonly name: string; readonly url: string; readonly token: string; readonly tools: readonly string[] };
  readonly proxy: { readonly url: string; readonly key: string };
};

/** What the pane's jail lets a CLI reach beside the session's own ports: `probe` the program it asks its version of
 *  (the CLI's binary) with the PATH it starts with; `read` its install and what it runs (a shell, its libraries);
 *  `write` its home and its working folder (the private folder is always writable); `connect` ports of its own (the
 *  pane's MCP server's); `proc` its words when it can't run without reading its own /proc/self (a glibc program's
 *  stack bounds). */
export type PtyPaneJailed = {
  readonly probe: string;
  readonly proc?: string;
  /** How many listening sockets it makes on loopback, where it won't start without them (agy's language server): the
   *  jail makes them itself, which nothing can connect to (pane-jail.ts PaneJailed.listens). */
  readonly listens?: number;
  readonly path: string;
  readonly read: readonly string[];
  readonly write: readonly string[];
  readonly connect?: readonly number[];
};

export type PtyPaneOptions = PtyPaneCommon & {
  readonly cli: AttachCli;
  /** The words each log line starts with ("claude-attach"). */
  readonly tag: string;
  /** A command's text as the sandbox runs it (the CLI's working directory linked there first). */
  readonly command?: (command: string) => string;
  /** The sandbox MCP server's bash too: for a CLI whose own shell is off. */
  readonly bash?: boolean;
  /** Where the sandbox MCP server's tools resolve a path the CLI names under its own working directory (pane-mcp.ts). */
  readonly cwd?: string;
  readonly jailed: PtyPaneJailed;
  /** The model proxy's policy, given the sandbox MCP server's tools. */
  readonly policy: (sandboxTools: readonly string[]) => ProviderPolicy | Promise<ProviderPolicy>;
  /** The CLI's own setup, once the parts are up: answers the program a terminal runs for each ask. */
  readonly configure: (parts: PtyPaneParts) => Promise<(ask: PtyAsk) => Promise<PtyProgram>>;
};

/** The isolation a CLI runs under, from the jail's: a CLI that reads /proc runs in the jail only where the pane has a
 *  uid of its own (tier A), which keeps every other process's /proc (the server's environment) from it. The jail's file
 *  layer can't give /proc/self alone (it would name the jail's own), and under tier B alone /proc is never a pane's:
 *  report why the jail cannot hold this CLI. */
export function ptyIsolation(isolation: PaneIsolation, jailed: Pick<PtyPaneJailed, "proc">): PaneIsolation {
  if (!jailed.proc || isolation.tier !== "B") return isolation;
  return { tier: "none", why: `${jailed.proc}, and a pane reads /proc only with a uid of its own (tier A); this host gives tier B alone` };
}

/** What a CLI reaches in the jail: its own reads (and /proc where it needs it, only ever under tier A), writes and
 *  ports, and the listening sockets the jail makes for it. */
export function ptyReach(jailed: PtyPaneJailed, isolation: PaneIsolation, own: { readonly write: readonly string[]; readonly connect: readonly number[] }): PtyReach {
  return {
    read: [...jailed.read, ...(jailed.proc && isolation.tier !== "none" && isolation.tier !== "B" ? ["/proc"] : [])],
    write: [...jailed.write, ...own.write],
    connect: [...own.connect, ...(jailed.connect ?? [])],
    ...(jailed.listens ? { listens: jailed.listens } : {}),
  };
}

/** What a terminal's CLI reaches in the jail (ptyReach). */
export type PtyReach = { readonly requireLoopback?: boolean; readonly read: readonly string[]; readonly write: readonly string[]; readonly connect: readonly number[]; readonly listens?: number };

export type PtyPane = { stop(): Promise<void>; readonly ended: Promise<string>; readonly host: PtyHost; readonly isolation: PaneIsolation };

/** `program` as a terminal runs it under `isolation`: in the jail (its arguments, every environment name kept by name,
 *  the terminal's names among them), or as it is. */
export function ptyProgramIn(program: PtyProgram, isolation: PaneIsolation, jail: string, reach: PtyReach, terminal?: { account: PaneAccount; session: string }): PtyProgram {
  const env = { ...TERMINAL_ENV, ...program.env };
  let { file, args } = program;
  if (inJail(isolation)) {
    const cli = { program: file, args, cwd: program.cwd, env, ...reach, ...(terminal ? { terminalSession: terminal.session } : {}) };
    args = paneJailArgs(cli, process.pid, isolation.tier === "none", isolation.uid);
    file = jail;
  }
  // The account also holds on a host with only network isolation or no jail.
  if (terminal) {
    const { helper, slot } = terminal.account;
    return { file: helper, args: ["run", String(slot), "--", file, ...args], cwd: program.cwd, env };
  }
  return { file, args, cwd: program.cwd, env };
}

/** The most of the jail's own lines, and of their bytes, that jailHead takes from the head of a terminal's output. */
export const JAIL_HEAD_LINES = 16;
export const JAIL_HEAD_BYTES = 8192;

/** A terminal's output, chunk by chunk, without the jail's own lines at its head: the jail says its gate (the runner's
 *  kernel, its Landlock ABI, the CLI's loopback ports) on its stderr, which under a terminal is the screen, before it
 *  starts the CLI. Those are the runner's, for its log (`said`), never the person's screen or the screen kept for the
 *  next viewer. Only the head is read: once a byte is not one of the jail's lines (or JAIL_HEAD_LINES lines or
 *  JAIL_HEAD_BYTES bytes are taken), every chunk passes as it is. A CLI that starts its own output with the jail's
 *  prefix can put that much in the log, as the jail's, and no more. One per terminal. */
export function jailHead(said: (line: string) => void): (chunk: string) => string {
  const mark = "agentrun-jail: ";
  let held = "";
  let taken = 0;
  let lines = 0;
  let done = false;
  const pass = () => {
    done = true;
    const out = held;
    held = "";
    return out;
  };
  return (chunk) => {
    if (done) return chunk;
    held += chunk;
    for (;;) {
      // Too short to tell yet: held until the next chunk says.
      if (held.length < mark.length) return mark.startsWith(held) ? "" : pass();
      if (!held.startsWith(mark)) return pass();
      const end = held.indexOf("\n");
      // Counted in UTF-8 bytes, as the jail wrote them: a line of wide characters is bounded as its bytes are.
      if (end < 0) return taken + Buffer.byteLength(held) > JAIL_HEAD_BYTES ? pass() : "";
      taken += Buffer.byteLength(held.slice(0, end + 1));
      if (taken > JAIL_HEAD_BYTES) return pass();
      said(held.slice(0, end).replace(/\r$/, ""));
      held = held.slice(end + 1);
      if (++lines >= JAIL_HEAD_LINES) return pass();
      if (!held) return "";
    }
  };
}

/** A terminal's mask: the jail's head taken first, then the pane's values cut from what is left. */
function paneMask(head: ((chunk: string) => string) | undefined, values: ((chunk: string) => string) | undefined): (chunk: string) => string {
  return (chunk) => {
    const shown = head ? head(chunk) : chunk;
    return values ? values(shown) : shown;
  };
}

export async function startPtyPane(opts: PtyPaneOptions): Promise<PtyPane> {
  const { log, tag } = opts;
  const redact = opts.redact ?? ((text: string) => text);
  const say = log && ((line: string) => log(`${tag}: ${line}`));
  const { peerModeOf, startModelProxy } = await import("@parcha/agentrun-kernel/host");
  const stops: (() => Promise<void>)[] = [];
  const stopAll = async () => {
    for (const stop of stops.splice(0).reverse()) await stop().catch(() => undefined);
  };
  let hostFailure: unknown;
  let stopped: Promise<void> | undefined;
  const stopOnce = () => (stopped ??= (async () => {
    await stopAll();
    if (hostFailure) throw hostFailure;
    say?.("stopped");
  })());
  try {
    await mkdir(opts.dir, { recursive: true, mode: 0o700 });
    if (!opts.paneSlot) stops.push(() => rm(opts.dir, { recursive: true, force: true }));
    // On a reserved account, finish writing the configuration as the runner before
    // handing over the directory. Probe under that account before opening the host.
    const jail = opts.jail ?? PANE_JAIL;
    const check = async (terminal?: { account: PaneAccount; session: string }) => {
      const probe = { requireLoopback: await requiresPaneJail(opts.serverFacts), ...(terminal ? { account: terminal.account, terminalSession: terminal.session } : {}), program: opts.jailed.probe, args: ["--version"], cwd: opts.dir, env: { PATH: opts.jailed.path }, read: [...opts.jailed.read, ...(opts.jailed.proc ? ["/proc"] : [])], ...(opts.jailed.listens ? { listens: opts.jailed.listens } : {}) };
      const files = ptyIsolation(await paneIsolation(jail, probe), opts.jailed);
      await checkPaneFiles(files, opts.serverFacts);
      const isolation = await holdNetwork(files, jail, probe);
      say?.(paneIsolationLine(isolation));
      return isolation;
    };
    const checked = opts.paneSlot ? undefined : await check();
    const runUid = opts.paneSlot?.uid ?? checked?.uid;

    // Let go on the session's one clock, as Codex's and pi's are: never while a tool or a model turn runs. A sandbox its
    // provider lost is let go (only while it is still the current one), so the next tool makes a new one.
    const clock = opts.clock ?? activityClock();
    const box = sharedBox<CodexBox>(async () => {
      let self: (CodexBox & { release(): Promise<void> }) | undefined;
      const made = await opts.makeBox((words) => {
        if (self) void box.drop(`it was lost: ${words}`, self);
      });
      self = made;
      return made;
    }, opts.boxIdleMs ?? BOX_IDLE_MS, clock, say);
    stops.push(() => box.drop("the session stopped"));
    const bridge = await startPaneBridge({ box, dir: opts.dir, clock, ...(opts.command ? { command: opts.command } : {}), ...(opts.secrets ? { secrets: opts.secrets } : {}), ...(opts.github ? { github: opts.github } : {}) });
    stops.push(() => bridge.close());
    const { startPaneMcp } = await import("./pane-mcp.js");
    const files = await startPaneMcp({ sandbox: { env: bridge.env, ...(opts.cwd ? { cwd: opts.cwd } : {}), ...(opts.bash ? { bash: true } : {}) }, journal: async () => undefined, redact, ...(say ? { log: say } : {}) });
    stops.push(() => files.close());

    const key = randomBytes(32).toString("base64url");
    const proxy = await startModelProxy(
      {
        policy: await opts.policy(files.tools),
        hooks: opts.hooks,
        ...(opts.refused ? { onRefused: ({ status, message }: { status: number; message: string }) => opts.refused!({ status, message }) } : {}),
        model: opts.route.model,
        origin: opts.route.provider.origin,
        credential: async () => (await opts.route.provider.credential()) ?? "",
        ...(opts.route.provider.refused ? { credentialRefused: opts.route.provider.refused } : {}),
        ...(opts.route.price ? { price: opts.route.price as never } : {}),
        ...(opts.route.fetch ? { fetch: opts.route.fetch } : {}),
        ...(opts.route.provider.headers ? { headers: opts.route.provider.headers } : {}),
        ...(opts.route.provider.gateway ? { gateway: opts.route.provider.gateway } : {}),
        redact,
        // Its run named on each line: a session's input bound lines (model proxy: input bound) are read by run.
        ...(log ? { log: (message: string, detail?: Record<string, unknown>) => log(proxyLogLine(`${tag} run ${opts.runId} model: `, message, detail)) } : {}),
        // The key from the session's CLIs alone, never from another process that read it (the proxy's peer check): each
        // terminal's CLI is admitted as it starts. Under tier A the CLI is the jail's uid, whose sockets the key admits.
        // Enforced, unless the host's environment asks for log only or off (PEER_CHECK_ENV), as every adapter's proxy.
        peers: { mode: peerModeOf(process.env), session: opts.runId, ...(runUid !== undefined ? { runUid } : {}) },
      },
      key,
    );
    stops.push(() => proxy.close());

    const program = await opts.configure({ bridge, sandbox: { name: SANDBOX_MCP, url: files.url, token: files.token, tools: files.tools }, proxy: { url: proxy.url, key } });
    const terminal = opts.paneSlot ? { account: await opts.paneSlot.prepare(), session: randomBytes(16).toString("hex") } : undefined;
    const isolation = checked ?? await check(terminal);
    const reach = ptyReach(opts.jailed, isolation, { write: [opts.dir], connect: [portOf(proxy.url), portOf(bridge.url), portOf(files.url)] });
    const jailed = inJail(isolation);
    const host = await startPtyHost({
      program: async (ask) => {
        const next = await program(ask);
        const requireLoopback = await checkPaneFiles(isolation, opts.serverFacts);
        return ptyProgramIn(next, isolation, jail, { ...reach, requireLoopback }, terminal);
      },
      ...(opts.paneSlot ? { stopProcesses: opts.paneSlot.stopProcesses } : {}),
      // The process that calls the proxy: the CLI, which the jail starts as its child where it runs one.
      spawned: (pid) => proxy.admitProcess(jailed ? jailedProcessOf(pid) : pid),
      ...(opts.live ? { bind: opts.live.bind } : {}),
      touch: clock.attach,
      ...(log ? { log: (line: string) => log(`${tag} ${redact(line)}`) } : {}),
      ...(opts.spawn ? { spawn: opts.spawn } : {}),
      // A value a command of the pane was given is cut from what its viewers are shown, and from the screen kept for
      // the next one, beside the bridge's own cut of what the CLI is sent.
      // In a jail, the jail's own lines at the head of each terminal (its gate: the runner's kernel, the CLI's ports) go
      // to the run's log, never the screen.
      ...(opts.secrets || jailed ? { mask: () => paneMask(jailed ? jailHead((line) => say?.(redact(line).slice(0, 600))) : undefined, opts.secrets && streamMask(() => opts.secrets!.shown())) } : {}),
    });
    // Close every other resource even if the account could not be stopped. The
    // loop must know the files may still be changing when it mirrors them.
    stops.push(() => host.stop().catch((error) => { hostFailure = error; }));

    const handed = await opts.hand.put({ cli: opts.cli, port: host.port, token: host.token, ...(opts.live ? { host: opts.live.host } : {}) });
    if (!handed) throw new Error("the run's claim is no longer this runner's: no session was handed over");
    stops.push(() => opts.hand.drop());
    say?.(`the terminal host for run ${opts.runId} on port ${host.port}`);
    // A pane of terminals ends with its claim alone: a conversation's CLI that ends is that terminal's, and the next attach
    // starts another.
    return { stop: stopOnce, ended: new Promise<string>(() => undefined), host, isolation };
  } catch (error) {
    await stopAll();
    throw error;
  }
}
