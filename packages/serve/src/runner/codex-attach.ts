// EXPERIMENTAL (AGENTRUN_EXPERIMENTAL_CODEX_TUI=1, a run started with `hold: true, hold_tui: "codex"`): a held run's live
// Codex session, for the person's own Codex TUI to attach to through the server (agent-attach.ts).
//
// Three places, as the run's own harness has them: the TUI on the person's machine is a client alone; the agent loop is
// `codex app-server`, headless, in this run's process on the runner, at the attach pin (ATTACH_CODEX_VERSION, checked
// against its npm integrity); every tool call runs in the run's computer, never here. Codex's only execution environment is
// `codex exec-server --listen stdio` started in the box through the run's computer client (process.start / write / read),
// behind a loopback WebSocket that the session's environments.toml names (`include_local = false`).
//
// Its model requests go through a model proxy of the run's own (the kernel's startModelProxy, Codex's policy), admitted
// and booked by the run's booking (`hooks`, the adapter loop's): on the run's ledger and under its cap, as its agent's
// would be. The proxy holds the provider's credential; Codex holds only the proxy's key.
//
// The session answers on an ephemeral port behind a capability token minted here (32 random bytes): handed over sealed
// under the run's claim (`hand`), never written to a file the run's folder or the box can read (the token file sits in
// this process's private folder, 0600, gone with the session). It lives as long as the hold's wait: stopped when the
// owner starts the agent, releases the computer, or the hold lapses. Each bridge connection keeps the hold from lapsing
// while the box is in use (`touch`).
import { randomBytes } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import type { CallOptions, ComputerClient } from "@parcha/agentrun-computer";
import type { ModelProxyHooks, ProviderPolicy } from "@parcha/agentrun-kernel/host";
import type { AttachHandover } from "../agent-attach.js";
import { CODEX_CLI } from "../attach-clis.js";
import { startCodexFront } from "./codex-front.js";

export { CODEX_TUI_FLAG } from "../agent-attach.js";

/** Where the session's process works: the run's computer's folder, as the run's own tools see it. */
export const BOX_CWD = "/workspace";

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
  readonly headers?: Readonly<Record<string, string>>;
};

export type CodexAttachOptions = {
  readonly runId: string;
  /** The run's computer (a sandbox), its protocol client, or its promise while the computer is still being made: the
   *  session starts without it (the TUI attaches and its thread waits for the box), and every call into the box waits for
   *  it. One that never comes (its promise rejects) stops the session, said in the run's log. */
  readonly client: ComputerClient | Promise<ComputerClient>;
  /** A private folder of this claim's (the harness's scratch): CODEX_HOME, the token file. Removed at the stop. */
  readonly dir: string;
  readonly model: CodexAttachModel;
  /** The run's booking of each model request (the adapter loop's session hooks). */
  readonly hooks: ModelProxyHooks;
  /** Where the session listens: the runner's live bind and host when it is on another host than its server
   *  (live-reach.ts); loopback otherwise. */
  readonly live?: { readonly host: string; readonly bind: string };
  /** The session handed over under the run's claim, and taken back (agent-attach.ts; held.ts in a run's own process). */
  readonly hand: { put(handover: AttachHandover): Promise<boolean>; drop(): Promise<void> };
  /** The hold's count: a box connection keeps the hold from lapsing (held-run.ts callStarted / callEnded). */
  readonly touch?: AttachTouch;
  /** The PATH Codex runs with. */
  readonly path?: string;
  /** The run's one redactor: a provider's own words in an error pass through it. */
  readonly redact?: (text: string) => string;
  readonly log?: (line: string) => void;
  /** The run's effort (low, medium, high): the session's reasoning effort, as the TUI shows it. */
  readonly effort?: string;
  /** Where the runner keeps the pinned Codex it fetched (ATTACH_CODEX_VERSION), across sessions; else ~/.cache/agentrun/codex. */
  readonly cache?: string;
  /** For tests: the Codex binary (else the pinned one, fetched and checked), and the box's (else fetched and checked in the box). */
  readonly binary?: string;
  readonly boxBinary?: string;
  /** For tests: the policy maker (else Codex's own, from the codex harness's package). */
  readonly policy?: (tools: readonly string[]) => ProviderPolicy;
};

export type CodexAttach = { stop(): Promise<void> };

/** The most of app-server's own stderr lines a session puts in the run's log. */
const LOGGED = 200;

type CallResult<T> = { ok: true; value: T } | { ok: false; error?: unknown };
async function call<T>(client: ComputerClient, method: string, params: unknown, options?: CallOptions): Promise<T> {
  const r = (await (client.call as (m: string, p: unknown, o?: CallOptions) => Promise<CallResult<T>>)(method, params, options)) as CallResult<T>;
  if (!r.ok) throw new Error(`computer ${method}: ${JSON.stringify((r as { error?: unknown }).error ?? null).slice(0, 300)}`);
  return r.value;
}

/** The bridge's calls: none waits for the folder's sync (CallOptions.sync). */
const BACKGROUND: CallOptions = { sync: "background" };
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
    `O=${baked}/${version}/package/vendor/$T/bin/codex`,
    'if [ -x "$O" ]; then printf %s "$O"; exit 0; fi',
    `D=${root}/${version}`,
    'B="$D/package/vendor/$T/bin/codex"',
    'if [ ! -x "$B" ]; then',
    '  mkdir -p "$D" && cd "$D"',
    `  npm pack --silent --json "@openai/codex@${version}-$P" > pack.json`,
    '  GOT=$(node -e \'process.stdout.write(JSON.parse(require("fs").readFileSync("pack.json","utf8"))[0].integrity)\')',
    '  if [ -z "$I" ] || [ "$GOT" != "$I" ]; then echo "the Codex package fetched is not the pinned one ($GOT)" >&2; rm -f ./*.tgz pack.json; exit 4; fi',
    '  tar -xzf ./*.tgz && rm -f ./*.tgz pack.json',
    "fi",
    'printf %s "$B"',
  ].join("\n");
}

/** The pinned Codex on the runner, fetched and checked as the box's is, kept under `cache` across sessions. */
async function runnerCodex(cache: string): Promise<string> {
  const { execFile } = await import("node:child_process");
  return new Promise((resolve, reject) => {
    execFile("bash", ["-c", boxCodexScript(ATTACH_CODEX_VERSION, ATTACH_CODEX_INTEGRITY, JSON.stringify(cache))], { timeout: 300_000, maxBuffer: 1 << 20 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`Codex ${ATTACH_CODEX_VERSION} on the runner: ${String(stderr).trim().slice(-400) || error.message}`));
      else resolve(String(stdout).trim());
    });
  });
}

async function boxCodex(client: ComputerClient, version: string, integrity: Readonly<Record<string, string>>): Promise<string> {
  // Its sync goes on in the background (CallOptions.sync): what it may fetch is Codex's own, never the run's work.
  const r = await call<{ exitCode: number | null; stdout: string; stderr: string; timedOut?: boolean }>(client, "exec.run", { argv: ["bash", "-lc", boxCodexScript(version, integrity)], timeoutMs: 300_000 }, BACKGROUND);
  if (r.exitCode !== 0) throw new Error(`Codex ${version} in the box: ${r.timedOut ? "timed out" : unb64(r.stderr).trim().slice(-400)}`);
  return unb64(r.stdout).trim();
}

/** One environment connection of Codex's = one exec-server in the box, its stdio relayed line by line to WebSocket
 *  frames (both sides speak newline-delimited JSON-RPC). The box's process is killed when the connection ends. */
export function bridgeConnection(ws: WebSocket, opts: CodexAttachOptions, box: Promise<{ client: ComputerClient; codex: string }>, live: Set<() => Promise<void>>): void {
  const { log } = opts;
  let client: ComputerClient | undefined;
  let id: string | undefined;
  let closed = false;
  // The frames not yet written: those before the process's start, and those that came while a write was on its way.
  const queued: string[] = [];
  let writing = false;
  opts.touch?.start();
  const end = async (why: string) => {
    if (closed) return;
    closed = true;
    live.delete(end as never);
    log?.(`codex-attach: the box's exec-server ${id ?? "-"} ends (${why})`);
    // exec-server ignores TERM in some boxes: KILL, at once (its state is Codex's to rebuild on a new connection).
    if (id && client) await call(client, "process.signal", { id, signal: "KILL" }).catch(() => undefined);
    if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.close();
    opts.touch?.end(Date.now());
  };
  live.add(() => end("session stopped"));
  // One write at a time, in order, each with every frame queued since the last: a write is a round trip to the box (over
  // E2B an HTTP request to envd), so the requests app-server sends at once go together rather than one round trip each.
  // No call of the bridge's waits for the folder's sync (CallOptions.sync): a write only hands exec-server its input,
  // and what that does to the folder is done when its answer comes back, which starts a sync of its own (the reads below).
  // Waiting on each write's sync held every next frame behind it.
  const flush = async () => {
    if (writing || !id || !client) return;
    writing = true;
    try {
      while (queued.length && !closed) {
        const data = queued.splice(0).map((frame) => (frame.endsWith("\n") ? frame : `${frame}\n`)).join("");
        await call(client, "process.write", { id, data: b64(data) }, BACKGROUND);
      }
    } catch (e) {
      await end(`write: ${(e as Error).message}`);
    } finally {
      writing = false;
    }
  };
  ws.on("message", (data) => {
    queued.push(data.toString());
    void flush();
  });
  ws.on("close", () => void end("connection closed"));
  void (async () => {
    try {
      // The box, once it is made: frames come before it and wait in the queue.
      const made = await box;
      if (closed) return;
      client = made.client;
      ({ id } = await call<{ id: string }>(client, "process.start", { argv: [made.codex, "exec-server", "--listen", "stdio"], cwd: BOX_CWD, stdin: true }, BACKGROUND));
      log?.(`codex-attach: the box's exec-server ${id} started`);
      if (closed) return void (await call(made.client, "process.signal", { id, signal: "KILL" }).catch(() => undefined));
      void flush();
      let offset = 0;
      let pending = "";
      while (!closed) {
        const r = await call<{ data: string; nextOffset: number; exited: boolean }>(made.client, "process.read", { id, stream: "stdout", offset, waitMs: 25_000 }, BACKGROUND);
        offset = r.nextOffset;
        if (r.data) {
          pending += unb64(r.data);
          let at: number;
          while ((at = pending.indexOf("\n")) >= 0) {
            const line = pending.slice(0, at).replace(/\r$/, "");
            pending = pending.slice(at + 1);
            if (line.trim() && ws.readyState === ws.OPEN) ws.send(line);
          }
          // In use: the hold's last call is now.
          opts.touch?.end(Date.now());
          opts.touch?.start();
        }
        if (r.exited) return void (await end("exec-server exited"));
      }
    } catch (e) {
      await end((e as Error).message);
    }
  })();
}

/** The hold's count: a call into the box started, and one ended (at its time). */
export type AttachTouch = { start(): void; end(at: number): void };

/** The loop's booking (`hooks`) and the hold's count (`touch`) for a session started before the loop has them (a session
 *  started beside its box's make): bound once, by `bind`. Until then a model request waits for the booking (its
 *  `beforeRequest`), the host has no note for one, and the count's calls are kept and given to it in order at the bind. */
export function lateBound(): { readonly hooks: ModelProxyHooks; readonly touch: AttachTouch; bind(hooks: ModelProxyHooks, touch?: AttachTouch): void } {
  let bound: ModelProxyHooks | undefined;
  let counted: AttachTouch | undefined;
  let bindNow!: (hooks: ModelProxyHooks) => void;
  const booking = new Promise<ModelProxyHooks>((resolve) => (bindNow = resolve));
  const kept: (["start"] | ["end", number])[] = [];
  return {
    hooks: {
      beforeRequest: async (request) => (await booking).beforeRequest(request),
      afterRequest: async (usage, ticket, ended) => (await booking).afterRequest(usage, ticket, ended),
      responded: async (ids, ticket) => (await booking).responded?.(ids, ticket),
      note: (model, request) => bound?.note?.(model, request),
      noteReturned: (note) => bound?.noteReturned?.(note),
    },
    touch: {
      start: () => (counted ? counted.start() : void kept.push(["start"])),
      end: (at) => (counted ? counted.end(at) : void kept.push(["end", at])),
    },
    bind(hooks, touch) {
      if (bound) return;
      bound = hooks;
      bindNow(hooks);
      if (!touch) return void kept.splice(0);
      for (const [kind, at] of kept.splice(0)) kind === "start" ? touch.start() : touch.end(at);
      counted = touch;
    },
  };
}

/** A model's own id, as Codex knows it: a gateway's `provider/model` route id without its provider. */
const bareModel = (model: string) => model.slice(model.lastIndexOf("/") + 1);

/** The session's config.toml: the run's model and effort, the run's model proxy as its one provider (its key in
 *  `keyEnv`), and the box as its sandbox and trusted folder. */
export function sessionConfig(opts: { readonly model: string; readonly effort?: string; readonly proxyUrl: string; readonly keyEnv: string }): string {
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
    "",
    "[analytics]",
    "enabled = false",
    "",
    // No sub-agents: the policy offers none of the collaboration tools (attachPolicy), and Codex sends a model its catalog
    // marks V2 (luna, sol) a developer message saying it can spawn them unless agents are off. As the headless harness's
    // config (run-adapters-codex config.ts) sets it.
    "[agents]",
    "enabled = false",
    "max_depth = 0",
    "",
    "[model_providers.agentrun]",
    'name = "AgentRun model proxy"',
    `base_url = ${toml(`${opts.proxyUrl}/v1`)}`,
    `env_key = ${toml(opts.keyEnv)}`,
    'wire_api = "responses"',
    "supports_websockets = false",
    "",
    `[projects.${toml(BOX_CWD)}]`,
    'trust_level = "trusted"',
    "",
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

/** Starts the run's Codex session: Codex in the box, the bridge, the run's model proxy, app-server behind its token,
 *  then the hand-over. A failure at any step leaves nothing running and throws. */
export async function startCodexAttach(opts: CodexAttachOptions): Promise<CodexAttach> {
  const { log } = opts;
  const codex = await import("@parcha/agentrun-harness-codex");
  const { startModelProxy } = await import("@parcha/agentrun-kernel/host");
  const version = ATTACH_CODEX_VERSION;
  const stops: (() => Promise<void>)[] = [];
  const stopAll = async () => {
    for (const stop of stops.splice(0).reverse()) await stop().catch(() => undefined);
  };
  let stopped: Promise<void> | undefined;
  const stopOnce = () => (stopped ??= (async () => {
    await stopAll();
    log?.("codex-attach: stopped");
  })());
  try {
    // The box's Codex, found once the box is made, beside everything below: the session needs the box only for its
    // thread, so the TUI attaches while the box is still being made.
    const box = Promise.resolve(opts.client).then(async (client) => {
      const codex = opts.boxBinary ?? (await boxCodex(client, version, ATTACH_CODEX_INTEGRITY));
      log?.(`codex-attach: Codex ${version} in the box at ${codex}`);
      return { client, codex };
    });
    // A box that never comes, or whose Codex cannot be had, stops the session (its TUI sees the connection end) rather
    // than leaving its thread waiting.
    box.catch((error: unknown) => {
      log?.(`codex-attach: the session has no box (${(error as Error)?.message ?? String(error)}): it stops`);
      void stopOnce();
    });
    const binary = opts.binary ?? (await runnerCodex(opts.cache ?? join(homedir(), ".cache", "agentrun", "codex")));
    log?.(`codex-attach: Codex ${version} on the runner at ${binary}`);

    // The box bridge: Codex's only environment, on loopback (app-server is this process's child).
    const connections = new Set<() => Promise<void>>();
    const bridge = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve, reject) => (bridge.once("listening", resolve), bridge.once("error", reject)));
    stops.push(async () => {
      for (const end of [...connections]) await end();
      await new Promise<void>((resolve) => bridge.close(() => resolve()));
    });
    const bridgePort = (bridge.address() as AddressInfo).port;
    bridge.on("connection", (ws) => bridgeConnection(ws, opts, box, connections));

    // The run's model proxy: the run's booking admits and books each request.
    const proxyKey = randomBytes(32).toString("base64url");
    const make = opts.policy ?? ((tools: readonly string[]) => codex.codexPolicy({ model: opts.model.model, tools: [...tools], ...(opts.model.plan ? { plan: true } : {}) }));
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
        ...(opts.redact ? { redact: opts.redact } : {}),
        ...(log ? { log: (message: string, detail?: Record<string, unknown>) => log(`codex-attach model: ${message}${detail ? ` ${JSON.stringify(detail).slice(0, 300)}` : ""}`) } : {}),
      },
      proxyKey,
    );
    stops.push(() => proxy.close());

    const home = join(opts.dir, "codex-home");
    await mkdir(home, { recursive: true, mode: 0o700 });
    const keyEnv = "AGENTRUN_SESSION_MODEL_KEY";
    await writeFile(join(home, "config.toml"), sessionConfig({ model: opts.model.model, ...(opts.effort ? { effort: opts.effort } : {}), proxyUrl: proxy.url, keyEnv }), { mode: 0o600 });
    await writeFile(
      join(home, "environments.toml"),
      ['default = "box"', "include_local = false", "", "[[environments]]", 'id = "box"', `url = ${toml(`ws://127.0.0.1:${bridgePort}`)}`, "initialize_timeout_sec = 120", ""].join("\n"),
      { mode: 0o600 },
    );
    const token = randomBytes(32).toString("base64url");
    const tokenFile = join(opts.dir, "attach-token");
    await writeFile(tokenFile, token, { mode: 0o600 });
    stops.push(() => rm(opts.dir, { recursive: true, force: true }));

    // Port 0: app-server says the port it took ("listening on ws://<bind>:<port>"). On loopback alone: the front
    // (codex-front.ts) is what the server reaches.
    const bind = opts.live?.bind ?? "127.0.0.1";
    const app: ChildProcess = spawn(binary, ["app-server", "--listen", "ws://127.0.0.1:0", "--ws-auth", "capability-token", "--ws-token-file", tokenFile], {
      cwd: opts.dir,
      env: { PATH: opts.path ?? "/usr/bin:/bin", HOME: home, CODEX_HOME: home, [keyEnv]: proxyKey, NO_COLOR: "1", RUST_LOG: "warn" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    stops.push(async () => {
      if (app.exitCode !== null || app.signalCode !== null) return;
      const gone = new Promise<void>((resolve) => app.once("exit", () => resolve()));
      app.kill("SIGTERM");
      const late = setTimeout(() => app.kill("SIGKILL"), 3_000);
      await gone;
      clearTimeout(late);
    });
    let tail = "";
    const port = await new Promise<number>((resolve, reject) => {
      const onData = (d: Buffer) => {
        tail = (tail + d.toString()).slice(-4000);
        const m = /listening on:?\s*ws:\/\/[^\s:]+:(\d+)/.exec(tail);
        if (m) resolve(Number(m[1]));
      };
      app.stdout!.on("data", onData);
      app.stderr!.on("data", onData);
      app.once("exit", (code) => reject(new Error(`codex app-server exited (${code}): ${tail.slice(-600)}`)));
      setTimeout(() => reject(new Error(`codex app-server did not listen in 30 s: ${tail.slice(-600)}`)), 30_000).unref();
    });
    app.stdout!.resume();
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
        log?.(`codex-attach app-server: ${(opts.redact ?? ((t: string) => t))(line).slice(0, 600)}${logged === LOGGED ? " (no more of its lines are kept)" : ""}`);
      }
    });

    // The front: every message passes through, but a person's `!command`, which it runs in the box.
    const front = await startCodexFront({
      upstream: port,
      bind,
      model: bareModel(opts.model.model),
      cwd: BOX_CWD,
      run: async ({ argv, cwd, timeoutMs, env, maxOutput }) => {
        const r = await call<{ exitCode: number | null; stdout: string; stderr: string; timedOut?: boolean }>((await box).client, "exec.run", { argv: [...argv], cwd, timeoutMs, ...(env ? { env } : {}), ...(maxOutput ? { maxOutput } : {}) });
        return { exitCode: r.exitCode, stdout: unb64(r.stdout), stderr: unb64(r.stderr), timedOut: r.timedOut === true };
      },
      ...(opts.touch ? { touch: opts.touch } : {}),
      ...(log ? { log } : {}),
    });
    stops.push(() => front.close());

    const handed = await opts.hand.put({ cli: CODEX_CLI, port: front.port, token, ...(opts.live ? { host: opts.live.host } : {}) });
    if (!handed) throw new Error("the run's claim is no longer this runner's: no session was handed over");
    stops.push(() => opts.hand.drop());
    log?.(`codex-attach: Codex session for run ${opts.runId} on port ${front.port} (app-server on ${port})`);

    // Stopped while it started (its box never came): what started after that stop goes too (the catch below).
    if (stopped) {
      await stopped;
      throw new Error("the session has no box: it stopped");
    }
    return { stop: stopOnce };
  } catch (error) {
    await stopAll();
    throw error;
  }
}
