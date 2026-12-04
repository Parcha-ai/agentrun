// EXPERIMENTAL (a pane whose CLI draws its own terminal UI on the runner: Claude Code, claude-attach.ts, and any CLI
// like it): what each such session is, whatever its CLI. A person's terminal attaches to the session's terminal host
// (pty-host.ts) through the server (agent-attach.ts); each conversation is a terminal of the host, its CLI's process,
// started when a person asks for it.
//
// Three places, as every pane: the CLI's loop here on the runner; every command and file in the agent's sandbox; the web
// and the run's MCP tools on the server. The session's own parts, in the order they start and the reverse they stop in:
//  - a private folder of the claim's (0700), removed at the stop;
//  - the sandbox (sharedBox), got when a tool first needs it, let go when idle and at the stop;
//  - the tool bridge (pane-bridge.ts) on loopback behind its own token, which runs each command and file operation in it;
//  - the session's own MCP server of the sandbox's files (pane-mcp.ts, `sandbox`: pi's read, write and edit, and bash
//    when the CLI's own shell is off), over the same bridge;
//  - the run's model proxy (the kernel's startModelProxy) under the CLI's policy, which offers the model the CLI's tools
//    that read nothing here and these servers' alone; the CLI holds its key, never a provider's;
//  - the CLI's own setup (its home's files, its environment, the program each terminal runs: `configure`);
//  - the terminal host, and the session handed over in the store for the server's attach route.
// A failure at any step stops what started and throws.
import { randomBytes } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ModelProxyHooks, ProviderPolicy } from "@parcha/agentrun-kernel/host";
import type { AttachHandover } from "../agent-attach.js";
import type { AttachCli } from "../attach-clis.js";
import { type AttachTouch, BOX_IDLE_MS, type CodexBox, sharedBox } from "./codex-attach.js";
import type { ModelRoute } from "./model-route.js";
import { type PaneBridge, startPaneBridge } from "./pane-bridge.js";
import { jailed } from "./pane-jail.js";
import { SANDBOX_MCP_NAME } from "./pane-mcp.js";
import { PtyEvents } from "./pty-events.js";
import { type PtyAsk, type PtyHost, type PtyProgram, startPtyHost } from "./pty-host.js";

/** The sandbox's shell program (pane-sh.ts), as built beside this file. */
export const PANE_SH = fileURLToPath(new URL("./pane-sh.js", import.meta.url));
/** `text` as one word of a POSIX shell's. */
export const shellWord = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/** The session's own MCP server of the sandbox's files, as the CLI's MCP config names it. */
export const SANDBOX_MCP = SANDBOX_MCP_NAME;

/** What a PTY pane's session takes whatever its CLI: where it runs, its sandbox, its model and its hand-over. */
export type PtyPaneCommon = {
  readonly runId: string;
  /** The sandbox, got now, the agent's workspace at /workspace: asked when a tool needs one and the session has none. */
  readonly makeBox: () => Promise<CodexBox>;
  /** A private folder of this claim's: the bridge's token, the CLI's MCP config and the like. Removed at the stop. */
  readonly dir: string;
  /** The run's model route: what its proxy forwards to (its provider's wire is the CLI's policy's to know). */
  readonly route: Pick<ModelRoute, "model" | "price" | "fetch"> & { readonly provider: Omit<ModelRoute["provider"], "api"> };
  readonly hooks: ModelProxyHooks;
  readonly live?: { readonly host: string; readonly bind: string };
  readonly hand: { put(handover: AttachHandover): Promise<boolean>; drop(): Promise<void> };
  readonly touch?: AttachTouch;
  readonly boxIdleMs?: number;
  readonly redact?: (text: string) => string;
  /** One journal entry on the run: each sandbox call (the sandbox MCP server's, the CLI's own shell's) is journaled. */
  readonly journal?: (kind: string, data: unknown) => Promise<unknown>;
  /** The session's events (pty-events.ts), told by every part that runs one, sent to a viewer that asks; made here when
   *  none is given. */
  readonly events?: PtyEvents;
  readonly log?: (line: string) => void;
  /** For tests: the terminal host's spawn. */
  readonly spawn?: Parameters<typeof startPtyHost>[0]["spawn"];
};

/** The parts a CLI's setup is given: the bridge (its environment names it to a client), the sandbox MCP server, and the
 *  model proxy with the key the CLI sends it. */
export type PtyPaneParts = {
  readonly bridge: PaneBridge;
  /** The sandbox's shell on the runner (pane-sh.ts): a program that runs its command (`-c <command>`, or its one argument)
   *  in the sandbox through the bridge. A CLI's own shell is this, never the runner's: its environment needs the
   *  bridge's (`bridge.env`) and RUNNER_CWD_ENV. */
  readonly shell: string;
  readonly sandbox: { readonly name: string; readonly url: string; readonly token: string; readonly tools: readonly string[] };
  readonly proxy: { readonly url: string; readonly key: string };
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
  /** The model proxy's policy, given the sandbox MCP server's tools. */
  readonly policy: (sandboxTools: readonly string[]) => ProviderPolicy | Promise<ProviderPolicy>;
  /** The CLI's own setup, once the parts are up: answers the program a terminal runs for each ask. */
  readonly configure: (parts: PtyPaneParts) => Promise<(ask: PtyAsk) => Promise<PtyProgram>>;
};

export type PtyPane = { stop(): Promise<void>; readonly ended: Promise<string>; readonly host: PtyHost };

export async function startPtyPane(opts: PtyPaneOptions): Promise<PtyPane> {
  const { log, tag } = opts;
  const redact = opts.redact ?? ((text: string) => text);
  const say = log && ((line: string) => log(`${tag}: ${line}`));
  const { startModelProxy } = await import("@parcha/agentrun-kernel/host");
  const stops: (() => Promise<void>)[] = [];
  const stopAll = async () => {
    for (const stop of stops.splice(0).reverse()) await stop().catch(() => undefined);
  };
  let stopped: Promise<void> | undefined;
  const stopOnce = () => (stopped ??= (async () => {
    await stopAll();
    say?.("stopped");
  })());
  try {
    await mkdir(opts.dir, { recursive: true, mode: 0o700 });
    stops.push(() => rm(opts.dir, { recursive: true, force: true }));

    const events = opts.events ?? new PtyEvents();
    stops.push(async () => events.close());
    const journal = opts.journal ?? (async () => undefined);

    const box = sharedBox<CodexBox>(() => opts.makeBox(), opts.boxIdleMs ?? BOX_IDLE_MS, say);
    stops.push(() => box.drop("the session stopped"));
    const bridge = await startPaneBridge({ box, dir: opts.dir, ...(opts.touch ? { touch: opts.touch } : {}), ...(opts.command ? { command: opts.command } : {}), journal, redact, events });
    stops.push(() => bridge.close());
    const { startPaneMcp } = await import("./pane-mcp.js");
    const files = await startPaneMcp({ sandbox: { env: bridge.env, ...(opts.cwd ? { cwd: opts.cwd } : {}), ...(opts.bash ? { bash: true } : {}) }, journal, redact, events, ...(say ? { log: say } : {}) });
    stops.push(() => files.close());

    // Each model request told as an event: its start, its first output and its end. The ticket the run's hooks return is
    // handed on as a copy (the proxy reads its fields), the request's id kept beside it.
    const ids = new WeakMap<object, { id: number; inner: unknown }>();
    const of = (ticket: unknown) => (ticket !== null && typeof ticket === "object" ? ids.get(ticket) : undefined);
    const hooks: ModelProxyHooks = {
      ...opts.hooks,
      beforeRequest: async (request) => {
        const id = events.modelStart();
        let inner: unknown;
        try {
          inner = await opts.hooks.beforeRequest(request);
        } catch (error) {
          events.modelEnd(id, "refused");
          throw error;
        }
        const ticket = { ...(inner !== null && typeof inner === "object" ? inner : {}) };
        ids.set(ticket, { id, inner });
        return ticket;
      },
      afterRequest: async (usage, ticket, ended) => {
        const mine = of(ticket);
        try {
          await opts.hooks.afterRequest(usage, mine ? mine.inner : ticket, ended);
        } finally {
          if (mine) events.modelEnd(mine.id, ended?.end ?? "answered");
        }
      },
      ...(opts.hooks.responded ? { responded: (found: Record<string, string>, ticket?: unknown) => opts.hooks.responded!(found, of(ticket)?.inner ?? ticket) } : {}),
      began: (ticket?: unknown) => {
        const mine = of(ticket);
        if (mine) events.modelFirst(mine.id);
        opts.hooks.began?.(mine ? mine.inner : ticket);
      },
    };

    const key = randomBytes(32).toString("base64url");
    const proxy = await startModelProxy(
      {
        policy: await opts.policy(files.tools),
        hooks,
        model: opts.route.model,
        origin: opts.route.provider.origin,
        credential: async () => (await opts.route.provider.credential()) ?? "",
        ...(opts.route.provider.refused ? { credentialRefused: opts.route.provider.refused } : {}),
        ...(opts.route.price ? { price: opts.route.price as never } : {}),
        ...(opts.route.fetch ? { fetch: opts.route.fetch } : {}),
        ...(opts.route.provider.headers ? { headers: opts.route.provider.headers } : {}),
        redact,
        ...(log ? { log: (message: string, detail?: Record<string, unknown>) => log(`${tag} model: ${message}${detail ? ` ${JSON.stringify(detail).slice(0, 300)}` : ""}`) } : {}),
      },
      key,
    );
    stops.push(() => proxy.close());

    // The sandbox's shell: one program the CLI runs as a shell, its commands sent to the bridge.
    const shell = join(opts.dir, "pane-sh");
    await writeFile(shell, `#!/bin/sh\nexec ${shellWord(process.execPath)} ${shellWord(PANE_SH)} "$@"\n`, { mode: 0o700 });
    const configured = await opts.configure({ bridge, shell, sandbox: { name: SANDBOX_MCP, url: files.url, token: files.token, tools: files.tools }, proxy: { url: proxy.url, key } });
    // Each terminal's CLI in its jail (pane-jail.ts): it writes its home and its working folder alone, and reads the
    // pane's folder (its settings, the shell above, the bridge's token).
    const program = async (ask: PtyAsk): Promise<PtyProgram> => {
      const cli = await configured(ask);
      return jailed(cli, { read: [opts.dir], write: [...(cli.env.HOME ? [cli.env.HOME] : []), cli.cwd] });
    };
    const host = await startPtyHost({
      program,
      ...(opts.live ? { bind: opts.live.bind } : {}),
      ...(opts.touch ? { touch: opts.touch } : {}),
      events,
      ...(log ? { log: (line: string) => log(`${tag} ${redact(line)}`) } : {}),
      ...(opts.spawn ? { spawn: opts.spawn } : {}),
    });
    stops.push(() => host.stop());

    const handed = await opts.hand.put({ cli: opts.cli, port: host.port, token: host.token, ...(opts.live ? { host: opts.live.host } : {}) });
    if (!handed) throw new Error("the run's claim is no longer this runner's: no session was handed over");
    stops.push(() => opts.hand.drop());
    say?.(`the terminal host for run ${opts.runId} on port ${host.port}`);
    // A pane of terminals ends with its claim alone: a conversation's CLI that ends is that terminal's, and the next attach
    // starts another.
    return { stop: stopOnce, ended: new Promise<string>(() => undefined), host };
  } catch (error) {
    await stopAll();
    throw error;
  }
}
