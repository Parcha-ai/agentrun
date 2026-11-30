/** Codex 0.172's read-only app-server config API awaits the authenticated cloud policy loader.
 * Only an empty requirements/config result is portable here. Raw responses and account identity
 * remain private to this capture; source file custody is checked by the snapshot reader. */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { nativeExecutable, nativeMetadata } from "./discovery.js";
import { sourceAccountMetadata, sourceAccountMatches } from "./source-account.js";
import { sourceRuntimeProtocol, type SourceSnapshotOptions, type SourceNativePolicy } from "./source-snapshot-types.js";
import { SourceSnapshotError } from "./source-snapshot-error.js";

const record = (value: unknown): value is Record<string, any> => value !== null && typeof value === "object" && !Array.isArray(value);
const canonical = (value: unknown): string => JSON.stringify(value, (_key, item) => record(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
// Native accountSession/list refreshes lastUsedAt while reading the active login. That timestamp
// is bookkeeping; every account/session identity and all policy/config fields retain exact custody.
function stableSessions(value: unknown): unknown {
  if (!record(value) || !Array.isArray(value.sessions)) throw unavailable();
  return { ...value, sessions: value.sessions.map(session => {
    if (!record(session) || !Number.isSafeInteger(session.lastUsedAt) || session.lastUsedAt < 0) throw unavailable();
    const { lastUsedAt: _lastUsedAt, ...identity } = session;
    return identity;
  }) };
}
const evidence: SourceNativePolicy = { source: "codex-app-server", version: 1, requirements: "none", managed_layers: "none" };
const unavailable = () => new SourceSnapshotError("source_unavailable", "The source account's effective policy could not be established. No native sign-in or policy was copied.");
const changed = () => new SourceSnapshotError("source_changed", "The source account or effective managed policy changed during capture.");
const identity = (value: Awaited<ReturnType<typeof stat>>) => [value.dev, value.ino, value.mode, value.size, value.mtimeMs, value.ctimeMs].join(":");
type State = { deadline: number; rpc?: PolicyRpc; baseline?: string; proven?: boolean; verified?: boolean; failed?: boolean };
const captures = new WeakMap<SourceSnapshotOptions, State>();

/** The only authorization entrypoint is the one-off deployment capture. Callers supply no policy
 * result; this wrapper enables a lazy native read when the descriptor reader finds a managed account. */
export async function withCodexPolicyCapture<T>(options: SourceSnapshotOptions, capture: () => Promise<T>): Promise<T> {
  if (sourceRuntimeProtocol(options.target.runtime) !== "codex-json" || options.target.version !== "0.172.0") return capture();
  const state: State = { deadline: Date.now() + Math.min(options.limits?.timeoutMs ?? 30_000, 120_000) };
  if (captures.has(options)) throw unavailable();
  captures.set(options, state);
  try {
    const result = await capture();
    if (state.proven && !state.verified) throw changed();
    return result;
  } finally { captures.delete(options); state.rpc?.close(); }
}

export function codexPolicyEvidence(options: SourceSnapshotOptions): SourceNativePolicy | undefined {
  return captures.get(options)?.proven ? { ...evidence } : undefined;
}

/** Receives only the reader's bounded, inode-bound private auth buffer. It never retains that
 * buffer, returns identity, or accepts a precomputed policy assertion from the caller. */
export async function inspectCodexPolicyAccount(options: SourceSnapshotOptions, bytes: Uint8Array, fresh: boolean): Promise<void> {
  const state = captures.get(options);
  if (!state || state.failed || sourceAccountMetadata(bytes).plan !== "managed") return;
  try {
    state.rpc ??= await PolicyRpc.start(options, state.deadline);
    const firstAccount = await state.rpc.call("account/read", { refreshToken: false });
    const sessions = await state.rpc.call("accountSession/list", { refreshWorkspaceMetadata: false });
    if (!sourceAccountMatches(bytes, firstAccount, sessions)) throw unavailable();
    const config = await state.rpc.call("config/read", { includeLayers: true, cwd: options.target.project });
    const requirements = await state.rpc.call("configRequirements/read", undefined);
    const lastAccount = await state.rpc.call("account/read", { refreshToken: false });
    if (!sourceAccountMatches(bytes, lastAccount, sessions) || canonical(firstAccount) !== canonical(lastAccount)) throw changed();
    if (!record(requirements) || requirements.requirements !== null || Object.keys(requirements).some(key => !["requirements", "supportsIndependentSpeedModes"].includes(key))) throw unavailable();
    if (!record(config) || !record(config.config) || !Array.isArray(config.layers) || config.layers.length > 100) throw unavailable();
    for (const layer of config.layers) {
      if (!record(layer) || !record(layer.name) || !record(layer.config) || typeof layer.version !== "string") throw unavailable();
      const kind = layer.name.type;
      if (["user", "project"].includes(kind)) continue;
      if (!["packagedDefaults", "mdm", "system", "enterpriseManaged", "sessionFlags", "legacyManagedConfigTomlFromFile", "legacyManagedConfigTomlFromMdm"].includes(kind)
        || Object.keys(layer.config).length) throw unavailable();
    }
    const current = canonical({ config, requirements, account: firstAccount, sessions: stableSessions(sessions) });
    await state.rpc.verifyExecutable();
    if (fresh) {
      if (!state.proven || state.baseline !== current) throw changed();
      state.verified = true;
    } else {
      state.baseline = current;
      state.proven = true;
    }
  } catch {
    if (fresh || state.proven) throw changed();
    // Keep a complete capture report for an unavailable/nonempty policy; the existing account
    // policy blocker remains because there is no private proof to attach to the snapshot.
    state.failed = true;
    state.rpc?.close();
  }
}

class PolicyRpc {
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  private nextId = 1;
  private total = 0;
  private text = "";
  private readonly decoder = new StringDecoder("utf8");
  private closed = false;
  private readonly abort = () => this.close();
  private constructor(private readonly child: ChildProcessWithoutNullStreams, private readonly options: SourceSnapshotOptions,
    private readonly deadline: number, private readonly executable: string, private readonly stamp: string) {
    child.stdout.on("data", (bytes: Buffer) => {
      this.total += bytes.length;
      if (this.total > 8 * 1024 * 1024) return this.close();
      this.text += this.decoder.write(bytes);
      for (let newline; (newline = this.text.indexOf("\n")) >= 0;) {
        const line = this.text.slice(0, newline); this.text = this.text.slice(newline + 1);
        if (!line.trim()) continue;
        let message: any;
        try { message = JSON.parse(line); } catch { return this.close(); }
        // Policy inspection never services tool, credential, approval or other server requests.
        if (!record(message) || message.method && message.id !== undefined) return this.close();
        if (message.id === undefined) continue;
        const request = this.pending.get(message.id);
        if (!request) return this.close();
        this.pending.delete(message.id); clearTimeout(request.timer);
        if (message.error !== undefined || !("result" in message)) request.reject(unavailable());
        else request.resolve(message.result);
      }
    });
    child.stderr.resume(); // Native diagnostics can contain local paths or account details.
    child.on("error", () => this.close()); child.on("close", () => this.close());
    child.stdin.on("error", () => this.close());
    options.signal?.addEventListener("abort", this.abort, { once: true });
    if (options.signal?.aborted) this.close();
  }
  static async start(options: SourceSnapshotOptions, deadline: number): Promise<PolicyRpc> {
    const environment: NodeJS.ProcessEnv = { ...options.environment, HOME: options.home, CODEX_HOME: options.codexHome ?? join(options.home, ".codex") };
    // File-backed selected ChatGPT authentication must be the process's actual authority.
    if (environment.OPENAI_API_KEY || environment.CODEX_API_KEY || options.target.selector.kind !== "project") throw unavailable();
    const found = await nativeExecutable("codex", environment);
    if (!found) throw unavailable();
    const executable = await realpath(found), stamp = identity(await stat(executable));
    const version = await nativeMetadata(executable, ["--version"], options.target.project, environment);
    if (version.code !== 0 || !/(?:^|\s)0\.172\.0(?=$|\s|\()/m.test(version.stdout) || identity(await stat(executable)) !== stamp) throw unavailable();
    const child = spawn(executable, ["app-server", "--listen", "stdio://"], { cwd: options.target.project, env: environment, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    const rpc = new PolicyRpc(child, options, deadline, executable, stamp);
    try {
      await rpc.call("initialize", { clientInfo: { name: "agentrun_source_policy", version: "1" }, capabilities: { experimentalApi: true } });
      child.stdin.write(JSON.stringify({ method: "initialized" }) + "\n");
      return rpc;
    } catch { rpc.close(); throw unavailable(); }
  }
  call(method: string, params: unknown): Promise<unknown> {
    if (this.closed || this.options.signal?.aborted || Date.now() >= this.deadline) return Promise.reject(unavailable());
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.close(), Math.max(1, Math.min(30_000, this.deadline - Date.now())));
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(JSON.stringify({ id, method, ...(params === undefined ? {} : { params }) }) + "\n");
    });
  }
  async verifyExecutable(): Promise<void> { if (this.closed || identity(await stat(this.executable)) !== this.stamp) throw changed(); }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.options.signal?.removeEventListener("abort", this.abort);
    for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(unavailable()); }
    this.pending.clear(); this.text = "";
    try { if (this.child.pid) process.kill(-this.child.pid, "SIGKILL"); } catch { /* process has exited */ }
    this.child.stdin.destroy(); this.child.stdout.destroy(); this.child.stderr.destroy();
  }
}
