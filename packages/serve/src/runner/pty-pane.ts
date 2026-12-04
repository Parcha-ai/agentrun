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
import { mkdir, rm } from "node:fs/promises";
import type { ModelProxyHooks, ProviderPolicy } from "@parcha/agentrun-kernel/host";
import type { AttachHandover } from "../agent-attach.js";
import type { AttachCli } from "../attach-clis.js";
import { type AttachTouch, BOX_IDLE_MS, type CodexBox, sharedBox } from "./codex-attach.js";
import type { ModelRoute } from "./model-route.js";
import { type PaneBridge, startPaneBridge } from "./pane-bridge.js";
import { type PtyAsk, type PtyHost, type PtyProgram, startPtyHost } from "./pty-host.js";

/** The session's own MCP server of the sandbox's files, as the CLI's MCP config names it. */
export const SANDBOX_MCP = "sandbox";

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
  readonly log?: (line: string) => void;
  /** For tests: the terminal host's spawn. */
  readonly spawn?: Parameters<typeof startPtyHost>[0]["spawn"];
};

/** The parts a CLI's setup is given: the bridge (its environment names it to a client), the sandbox MCP server, and the
 *  model proxy with the key the CLI sends it. */
export type PtyPaneParts = {
  readonly bridge: PaneBridge;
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

    const box = sharedBox<CodexBox>(() => opts.makeBox(), opts.boxIdleMs ?? BOX_IDLE_MS, say);
    stops.push(() => box.drop("the session stopped"));
    const bridge = await startPaneBridge({ box, dir: opts.dir, ...(opts.touch ? { touch: opts.touch } : {}), ...(opts.command ? { command: opts.command } : {}) });
    stops.push(() => bridge.close());
    const { startPaneMcp } = await import("./pane-mcp.js");
    const files = await startPaneMcp({ sandbox: { env: bridge.env, ...(opts.cwd ? { cwd: opts.cwd } : {}), ...(opts.bash ? { bash: true } : {}) }, journal: async () => undefined, redact, ...(say ? { log: say } : {}) });
    stops.push(() => files.close());

    const key = randomBytes(32).toString("base64url");
    const proxy = await startModelProxy(
      {
        policy: await opts.policy(files.tools),
        hooks: opts.hooks,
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

    const program = await opts.configure({ bridge, sandbox: { name: SANDBOX_MCP, url: files.url, token: files.token, tools: files.tools }, proxy: { url: proxy.url, key } });
    const host = await startPtyHost({
      program,
      ...(opts.live ? { bind: opts.live.bind } : {}),
      ...(opts.touch ? { touch: opts.touch } : {}),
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
