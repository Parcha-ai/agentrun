// EXPERIMENTAL (a pi pane, runner/pi-attach.ts): the one extension a pane's pi runs with (`-ne -e <this file>`), loaded
// by pi's own extension loader inside pi's process, so it imports nothing of AgentRun's: only Node's own modules and
// pi's (which pi's loader hands its own copy of).
//
// pi's tools are pi's own: read, write, edit and bash are pi's definitions (their schema, words, truncation and how a
// TUI draws them), each given remote operations, as pi's Gondolin example routes its tools into a VM. Every operation
// (a file's probe, read or write, a command) is one call to the pane's tool bridge in the runner (pi-attach.ts), which
// runs it in the agent's sandbox (pi-box.ts) and streams its bytes back. A person's `!command` goes the same way
// (user_bash). The tools work in /workspace, the sandbox's folder: pi's own working directory is `/` on the runner, which
// no tool reaches.
//
// A result pi cuts (bash's, an MCP tool's) names a file with its whole text, which pi writes in its TMPDIR on the runner
// (the claim's own folder, pi-attach.ts). Each is copied into the sandbox (the bridge's /keep), and the model is told
// the sandbox's path, where read and bash reach it: by this extension's hooks, as a TUI is by the relay's (pi-attach.ts
// withSandboxOutputs).
//
// /resume and /tree are pi's interactive commands, which its RPC mode has none of: here as commands of this extension,
// each a pick (ctx.ui.select, a dialog any RPC client draws) then pi's own switchSession or navigateTree.
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { sep } from "node:path";
import type { BashOperations, EditOperations, ExtensionAPI, ExtensionCommandContext, ReadOperations, SessionTreeNode, WriteOperations } from "@earendil-works/pi-coding-agent";
import { createBashToolDefinition, createEditToolDefinition, createReadToolDefinition, createWriteToolDefinition, SessionManager } from "@earendil-works/pi-coding-agent";
import { SESSION_STATUS } from "./pi-session-status.js";

/** The folder the tools work in: the sandbox's, the agent's workspace mounted there (codex-attach.ts BOX_CWD). */
export const CWD = "/workspace";
/** Where the runner's tool bridge answers, and the file its token is in (pi-attach.ts). */
export const BRIDGE_ENV = "AGENTRUN_PANE_BRIDGE";
export const BRIDGE_TOKEN_ENV = "AGENTRUN_PANE_BRIDGE_TOKEN_FILE";

/** One call to the bridge at `path`: each piece of output (base64 bytes) as it comes to `onOutput`, then its last line's
 *  value. A failure is thrown with its words and, for a file's, Node's code (ENOENT), as a local call's would be. */
export async function bridgeCall<T>(path: string, body: unknown, signal: AbortSignal | undefined, onOutput: (data: Buffer) => void = () => {}, env: NodeJS.ProcessEnv = process.env): Promise<T> {
  const base = env[BRIDGE_ENV];
  const tokenFile = env[BRIDGE_TOKEN_ENV];
  if (!base || !tokenFile) throw new Error("this pi runs in no pane: its tools have nowhere to run");
  const token = readFileSync(tokenFile, "utf8").trim();
  const response = await fetch(`${base}${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body), ...(signal ? { signal } : {}) });
  if (!response.ok || !response.body) throw new Error(`the pane's tool bridge answered ${response.status}: ${(await response.text().catch(() => "")).slice(0, 300)}`);
  const decoder = new TextDecoder();
  let pending = "";
  let last: { done?: T; failed?: string; code?: string } | undefined;
  const take = (line: string) => {
    if (!line.trim()) return;
    const message = JSON.parse(line) as { output?: string; done?: T; failed?: string; code?: string };
    if (typeof message.output === "string") onOutput(Buffer.from(message.output, "base64"));
    else last = message;
  };
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    pending += decoder.decode(chunk, { stream: true });
    let at: number;
    while ((at = pending.indexOf("\n")) >= 0) {
      take(pending.slice(0, at));
      pending = pending.slice(at + 1);
    }
  }
  take(pending + decoder.decode());
  if (last?.failed !== undefined) throw Object.assign(new Error(last.failed), last.code ? { code: last.code } : {});
  if (last === undefined || !("done" in last)) throw new Error("the pane's tool bridge ended the call with no answer");
  return last.done as T;
}

/** The paths of pi's output files (utils/output-files.ts: `<TMPDIR>/pi-<kind>-<16 hex><ext>`) in `text`. */
export function spillPaths(text: string, dir: string = tmpdir()): string[] {
  const escaped = dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [...new Set(text.match(new RegExp(`${escaped}/pi-[a-z]+-[0-9a-f]{16}(?:\\.[A-Za-z0-9]{1,16})?`, "g")) ?? [])];
}

/** What the model is told in place of an output file's path when the sandbox could not take the file. */
export const NOT_KEPT = "(not kept: the sandbox could not take it)";

/** Each output file of pi's named in `value` kept in the sandbox (`keep`, the sandbox's path, or undefined when it could
 *  not be), and `value` with each such path swapped for the sandbox's (or NOT_KEPT); undefined when it names none. */
export async function keptIn<T>(value: T, keep: (path: string) => Promise<string | undefined>, dir: string = tmpdir()): Promise<T | undefined> {
  const text = JSON.stringify(value);
  if (text === undefined) return undefined;
  const found = spillPaths(text, dir);
  if (found.length === 0) return undefined;
  let swapped = text;
  for (const from of found) swapped = swapped.split(from).join((await keep(from)) ?? NOT_KEPT);
  return JSON.parse(swapped) as T;
}

/** The image pi reads a file as, from its first bytes, as pi's own check tells (utils/mime.ts): JPEG, PNG (not an
 *  animated one), GIF, WebP, BMP; else none, a text file. */
export function imageMimeType(head: Uint8Array): string | null {
  const at = (offset: number, text: string) => text.split("").every((char, i) => head[offset + i] === char.charCodeAt(0));
  const u32 = (offset: number) => offset + 4 <= head.length ? ((head[offset]! << 24) | (head[offset + 1]! << 16) | (head[offset + 2]! << 8) | head[offset + 3]!) >>> 0 : -1;
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return head[3] === 0xf7 ? null : "image/jpeg";
  if ([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((byte, i) => head[i] === byte)) {
    if (!(head.length >= 16 && u32(8) === 13 && at(12, "IHDR"))) return null;
    // Animated (an acTL chunk before the first IDAT): not an image pi sends.
    for (let offset = 8; offset + 8 <= head.length;) {
      if (at(offset + 4, "acTL")) return null;
      if (at(offset + 4, "IDAT")) break;
      const next = offset + 8 + u32(offset) + 4;
      if (next <= offset || next > head.length) break;
      offset = next;
    }
    return "image/png";
  }
  if (at(0, "GIF87a") || at(0, "GIF89a")) return "image/gif";
  if (at(0, "RIFF") && at(8, "WEBP")) return "image/webp";
  if (at(0, "BM") && isBmp(head)) return "image/bmp";
  return null;
}

/** pi's BMP check (its utils/mime.ts isBmp): a header whose sizes, offsets, planes and depth hold together. */
function isBmp(head: Uint8Array): boolean {
  const u16 = (offset: number) => head[offset]! | (head[offset + 1]! << 8);
  const u32 = (offset: number) => (head[offset]! | (head[offset + 1]! << 8) | (head[offset + 2]! << 16) | (head[offset + 3]! << 24)) >>> 0;
  if (head.length < 26) return false;
  const size = u32(2);
  const pixels = u32(10);
  const dib = u32(14);
  if (size !== 0 && size < 26) return false;
  if (pixels < 14 + dib) return false;
  if (size !== 0 && pixels >= size) return false;
  let planes: number;
  let bits: number;
  if (dib === 12) [planes, bits] = [u16(22), u16(24)];
  else if (dib >= 40 && dib <= 124) {
    if (head.length < 30) return false;
    [planes, bits] = [u16(26), u16(28)];
  } else return false;
  return planes === 1 && [1, 4, 8, 16, 24, 32].includes(bits);
}

type Probe = { readable: boolean; writable: boolean; head: Buffer };

/** The operations of one tool call, in the sandbox through the bridge. A path's probe (whether it is there, readable,
 *  writable, and its first bytes) is asked once per call, so a read is two programs in the sandbox: its probe, then
 *  its bytes. `mode` is what access checks: read (pi's read) or read and write (pi's edit). */
export function sandboxOperations(signal: AbortSignal | undefined, mode: "r" | "rw" = "r", env: NodeJS.ProcessEnv = process.env): ReadOperations & WriteOperations & EditOperations {
  const probes = new Map<string, Promise<Probe>>();
  const probe = (path: string) => {
    let asked = probes.get(path);
    if (!asked) {
      asked = bridgeCall<{ readable: boolean; writable: boolean; head: string }>("/probe", { path }, signal, undefined, env).then((got) => ({ ...got, head: Buffer.from(got.head, "base64") }));
      probes.set(path, asked);
    }
    return asked;
  };
  return {
    access: async (path) => {
      const got = await probe(path);
      if (!got.readable || (mode === "rw" && !got.writable)) throw Object.assign(new Error(`EACCES: permission denied, access '${path}'`), { code: "EACCES" });
    },
    detectImageMimeType: async (path) => imageMimeType((await probe(path)).head),
    // pi's read shows what it reads, so the bridge cuts any key a command of the pane was given from it (`shown`). A
    // write or an edit reads the file to write it back: it gets the bytes as they are, so a key in the file stays.
    readFile: async (path) => {
      const parts: Buffer[] = [];
      await bridgeCall("/read", { path, ...(mode === "r" ? { shown: true } : {}) }, signal, (data) => parts.push(data), env);
      return Buffer.concat(parts);
    },
    createReadStream: (path, options) => readStream(path, options.signal ?? signal, env, mode === "r"),
    // The file's folders are made by its write (pi's write asks this first): one program, not two.
    mkdir: async () => {},
    writeFile: async (path, content) => {
      probes.delete(path);
      await bridgeCall("/write", { path, content }, signal, undefined, env);
    },
  };
}

/** A file's bytes as they come from the sandbox; its reader stopping (enough lines) ends the read there. */
async function* readStream(path: string, signal: AbortSignal | undefined, env: NodeJS.ProcessEnv = process.env, shown = false): AsyncGenerator<Uint8Array> {
  const stop = new AbortController();
  const off = () => stop.abort(signal?.reason);
  signal?.addEventListener("abort", off, { once: true });
  const queue: Buffer[] = [];
  let wake: (() => void) | undefined;
  let finished = false;
  let failure: unknown;
  const call = bridgeCall("/read", { path, ...(shown ? { shown: true } : {}) }, stop.signal, (data) => {
    queue.push(data);
    wake?.();
  }, env).then(
    () => void (finished = true),
    (error: unknown) => void ((failure = error), (finished = true)),
  ).finally(() => wake?.());
  try {
    for (;;) {
      if (queue.length) {
        yield queue.shift()!;
        continue;
      }
      if (finished) break;
      await new Promise<void>((resolve) => (wake = resolve));
      wake = undefined;
    }
    await call;
    if (failure && !stop.signal.aborted) throw failure;
  } finally {
    signal?.removeEventListener("abort", off);
    if (!finished) stop.abort(new Error("the read had what it needed"));
  }
}

/** A shell command in the sandbox, as pi's bash runs one: its output as it comes, its exit code; `aborted` and
 *  `timeout:<s>` thrown as pi's own shell throws them. pi's environment is not sent: the sandbox runs every program with
 *  its own. */
export const sandboxBash = (cwd?: string, env: NodeJS.ProcessEnv = process.env): BashOperations => ({
  exec: async (command, givenCwd, { onData, signal, timeout }) => {
    const stop = new AbortController();
    const off = () => stop.abort(signal?.reason);
    signal?.addEventListener("abort", off, { once: true });
    let timedOut = false;
    const timer = timeout && timeout > 0 ? setTimeout(() => ((timedOut = true), stop.abort(new Error("timeout"))), timeout * 1000) : undefined;
    try {
      return await bridgeCall<{ exitCode: number | null }>("/exec", { command, cwd: cwd ?? givenCwd }, stop.signal, onData, env);
    } catch (error) {
      if (signal?.aborted) throw new Error("aborted");
      if (timedOut) throw new Error(`timeout:${timeout}`);
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", off);
    }
  },
});

/** pi's tool `shown` (what the model and a TUI see), each call run by a definition made for it (`make`, its operations
 *  bound to the call's signal) in CWD: pi hands a tool the session's working directory (`/` on the runner), which is not
 *  where its files are. */
function inSandbox<D extends { execute: (...args: never[]) => unknown }>(shown: D, make: (signal: AbortSignal | undefined) => D): D {
  return {
    ...shown,
    execute: (id: string, params: unknown, signal: AbortSignal | undefined, onUpdate: unknown, ctx: object | undefined) =>
      (make(signal).execute as (...args: unknown[]) => unknown)(id, params, signal, onUpdate, ctx && Object.create(ctx, { cwd: { value: CWD } })),
  } as D;
}

/** A line naming a session to pick it by: its name or first message, its messages, when it was last written. */
const sessionLine = (info: { name?: string; firstMessage: string; messageCount: number; modified: Date }) =>
  `${(info.name || info.firstMessage || "(empty)").replace(/\s+/g, " ").slice(0, 70)}  (${info.messageCount} messages, ${info.modified.toISOString().slice(0, 16).replace("T", " ")})`;

/** The session's tree as lines to pick from: each user message, indented one step past each fork above it, those on the
 *  current branch marked. */
function treeLines(roots: SessionTreeNode[], onBranch: ReadonlySet<string>): { line: string; id: string }[] {
  const out: { line: string; id: string }[] = [];
  const walk = (node: SessionTreeNode, depth: number) => {
    const entry = node.entry as { id: string; type: string; message?: { role?: string; content?: unknown } };
    if (entry.type === "message" && entry.message?.role === "user") {
      const content = entry.message.content;
      const text = typeof content === "string" ? content : Array.isArray(content) ? content.map((part: { text?: string }) => part.text ?? "").join(" ") : "";
      out.push({ id: entry.id, line: `${"  ".repeat(depth)}${onBranch.has(entry.id) ? "* " : "  "}${text.replace(/\s+/g, " ").slice(0, 70) || "(empty)"}` });
    }
    for (const child of node.children) walk(child, node.children.length > 1 ? depth + 1 : depth);
  };
  for (const root of roots) walk(root, 0);
  return out;
}

/** `lines` as options a pick can tell apart. pi's select answers with the option's text, so a line that repeats an
 *  earlier one (the same prompt twice in /tree, two sessions alike in /resume) gets its count among its twins after it,
 *  " (2)", " (3)", or a higher one where that text is taken already. Each option's index is its line's. */
export function distinctOptions(lines: readonly string[]): string[] {
  const taken = new Set(lines);
  const seen = new Map<string, number>();
  return lines.map((line) => {
    const count = (seen.get(line) ?? 0) + 1;
    seen.set(line, count);
    if (count === 1) return line;
    let n = count;
    while (taken.has(`${line} (${n})`)) n += 1;
    const option = `${line} (${n})`;
    taken.add(option);
    return option;
  });
}

/** Whether `file` is a session file of this pane's: a regular file (not a link) ending in .jsonl whose real path is in
 *  `dir`'s real path, links resolved. pi opens any path it is told to switch to as the runner's user; only the pane's
 *  own sessions are ever its to open. */
export function ownSessionFile(file: unknown, dir: string): boolean {
  if (typeof file !== "string" || !file.endsWith(".jsonl")) return false;
  try {
    if (!lstatSync(file).isFile()) return false;
    return realpathSync(file).startsWith(realpathSync(dir) + sep);
  } catch {
    return false;
  }
}

/** The status a session switch is said on (ctx.ui.setStatus, an RPC extension_ui_request every attached client gets):
 *  pi's RPC answers a new_session, a switch or a fork to the client that asked alone, and an extension's /resume or
 *  /tree to none, so a TUI reads this key, whatever its text, as "the session changed" and draws it anew. */
export { SESSION_STATUS };

/** /resume's mark of the session the pane is on (picking it stays there), and the others' place for it. */
export const CURRENT = "* ";
const NOT_CURRENT = "  ";

/** The most one request is taken to have cost, as the run's model proxy takes it
 *  (packages/run-adapters/src/host/proxy.ts MAX_REQUEST_USD). */
const MAX_REQUEST_USD = 1000;
const figure = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) && value > 0 && value <= MAX_REQUEST_USD ? value : undefined);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The usage a provider's stream event carries, where it carries one: a Messages event's (message_start, message_delta,
 *  as the run's translated route writes them too), a Chat Completions chunk's, a Responses event's response's. */
export function usageOfEvent(data: unknown): Record<string, unknown> | undefined {
  if (!isObject(data)) return undefined;
  if (isObject(data.usage)) return data.usage;
  if (isObject(data.message) && isObject(data.message.usage)) return data.message.usage;
  if (isObject(data.response) && isObject(data.response.usage)) return data.response.usage;
  return undefined;
}

/** What an answer's last usage says it cost, by the rule the run's model proxy books it by (packages/run-adapters/src/host/proxy.ts
 *  usageCostOf): OpenRouter's `cost`, the run's translated route's (which passes OpenRouter's on); with the person's own
 *  provider key (`is_byok`), that fee and the provider's charge beside it (`cost_details`), else unknown. Only a positive
 *  figure counts; none is unknown, never $0. */
export function statedCostOf(usage: unknown): number | undefined {
  if (!isObject(usage)) return undefined;
  const cost = figure(usage.cost);
  if (cost === undefined || usage.is_byok !== true) return cost;
  const details = usage.cost_details;
  if (!isObject(details)) return undefined;
  const part = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined);
  const prompt = part(details.upstream_inference_prompt_cost);
  const completion = part(details.upstream_inference_completions_cost);
  const upstream = part(details.upstream_inference_cost) ?? (prompt !== undefined && completion !== undefined ? prompt + completion : undefined);
  return upstream === undefined ? undefined : figure(cost + upstream);
}

/** An answer of pi's with its cost at `usd`, the figure the run booked it at, where its provider stated one; else as pi
 *  priced it, at the model's price in its models.json, which is the run's for an answer that states none. */
export function bookedAnswer<M extends { role: string; stopReason?: string; usage?: { cost?: { total: number } } }>(message: M, usd: number | undefined): M | undefined {
  if (usd === undefined || message.role !== "assistant" || message.stopReason === "aborted" || !message.usage?.cost) return undefined;
  if (message.usage.cost.total === usd) return undefined;
  return { ...message, usage: { ...message.usage, cost: { ...message.usage.cost, total: usd, totalFromProvider: true } } };
}

export default function piPane(pi: ExtensionAPI): void {
  // Each switch, whoever made it (a TUI's /new, another's /resume, a /tree), said to every TUI attached.
  let switches = 0;
  const switched = (ctx: { ui: { setStatus(key: string, text: string | undefined): void } }) => ctx.ui.setStatus(SESSION_STATUS, String(++switches));
  pi.on("session_start", (event, ctx) => {
    if (event.reason !== "startup" && event.reason !== "reload") switched(ctx);
  });
  pi.on("session_tree", (_event, ctx) => switched(ctx));
  // Each answer's cost as the run booked it. pi prices an answer at its models.json price, the route's: what the run books
  // where the provider states nothing. Where it states what it charged (OpenRouter's usage accounting, passed on by the
  // run's translated route), the run books that figure (the model proxy's usageCostOf) and pi, whose provider here is the
  // proxy and not OpenRouter, would not read it; so its footer and session file would say another figure than the run's.
  // The last usage of the request in flight is kept and its stated figure set on the answer as it ends. A stopped answer
  // (aborted) stays as pi priced it: the run books it by what it can have streamed.
  let lastUsage: Record<string, unknown> | undefined;
  pi.on("before_provider_request", () => {
    lastUsage = undefined;
  });
  pi.on("provider_stream_event", (event) => {
    lastUsage = usageOfEvent(event.data) ?? lastUsage;
  });
  pi.on("message_end", (event) => {
    if (event.message.role !== "assistant") return undefined;
    const usd = statedCostOf(lastUsage);
    lastUsage = undefined;
    const message = bookedAnswer(event.message as never, usd);
    return message ? { message } : undefined;
  });
  // Each call's operations are its own: a path probed once per call, the call's signal stopping its programs.
  const tools = [
    inSandbox(createReadToolDefinition(CWD), (signal) => createReadToolDefinition(CWD, { operations: sandboxOperations(signal, "r") })),
    inSandbox(createWriteToolDefinition(CWD), (signal) => createWriteToolDefinition(CWD, { operations: sandboxOperations(signal, "rw") })),
    inSandbox(createEditToolDefinition(CWD), (signal) => createEditToolDefinition(CWD, { operations: sandboxOperations(signal, "rw") })),
    // No session variables (PI_SESSION_ID and the rest): pi's environment is not the sandbox's.
    inSandbox(createBashToolDefinition(CWD, { exposeSessionEnvironment: false }), () => createBashToolDefinition(CWD, { operations: sandboxBash(), exposeSessionEnvironment: false })),
  ];
  for (const tool of tools) pi.registerTool(tool as never);
  pi.on("user_bash", () => ({ operations: sandboxBash(CWD) }));
  // pi's output files, each kept once: a tool's result's as it ends, so its session, a TUI and the model name the
  // sandbox's path.
  const kept = new Map<string, Promise<string | undefined>>();
  const keep = (from: string) => {
    let asked = kept.get(from);
    if (!asked) {
      asked = bridgeCall<{ path: string }>("/keep", { path: from }, undefined).then((got) => got.path, () => undefined);
      kept.set(from, asked);
    }
    return asked;
  };
  pi.on("tool_result", async (event) => {
    const result = { content: event.content, details: event.details, ...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}) };
    return (await keptIn(result, keep)) as typeof result | undefined;
  });
  // A person's `!command` cut, as the model is told it: its file named by its message alone (pi's convertToLlm says the
  // path), kept in the sandbox or not named; one of an earlier claim, gone with that claim's folder, is not named. pi's
  // answer to the command and its session keep the runner's path, which the relay names a client by the sandbox's.
  pi.on("context", async (event) => {
    let changed = false;
    const messages = await Promise.all(event.messages.map(async (message) => {
      const from = message.role === "bashExecution" ? (message as { fullOutputPath?: unknown }).fullOutputPath : undefined;
      if (typeof from !== "string") return message;
      changed = true;
      return { ...message, fullOutputPath: await keep(from) };
    }));
    return changed ? { messages } : undefined;
  });
  // A switch goes only to a session of this pane's (its /resume's pick, from its own folder): pi's switchSession opens
  // whatever path it is given, so one named another way (another run's session, a file a link points at) is refused.
  pi.on("session_before_switch", (event, ctx) => {
    if (event.reason === "new" && event.targetSessionFile === undefined) return undefined;
    return ownSessionFile(event.targetSessionFile, ctx.sessionManager.getSessionDir()) ? undefined : { cancel: true };
  });
  pi.on("before_agent_start", (event) => {
    (event as { systemPromptOptions: { cwd: string } }).systemPromptOptions.cwd = CWD;
  });
  pi.registerCommand("resume", {
    description: "Resume another session of this pane",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      // Read at each call: the session it is on now, whichever TUI switched to it.
      const here = ctx.sessionManager.getSessionFile();
      const dir = ctx.sessionManager.getSessionDir();
      const sessions = (await SessionManager.listAll(dir)).filter((info) => ownSessionFile(info.path, dir)).sort((a, b) => b.modified.getTime() - a.modified.getTime());
      if (!sessions.some((info) => info.path !== here)) return void ctx.ui.notify("This pane has no other session.", "info");
      const lines = distinctOptions(sessions.map((info) => `${info.path === here ? CURRENT : NOT_CURRENT}${sessionLine(info)}`));
      const picked = await ctx.ui.select("Resume a session", lines);
      const at = picked === undefined ? -1 : lines.indexOf(picked);
      if (at >= 0 && sessions[at]!.path !== here) await ctx.switchSession(sessions[at]!.path);
    },
  });
  pi.registerCommand("tree", {
    description: "Go back to an earlier message of this session, on a new branch",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      const onBranch = new Set(ctx.sessionManager.getBranch().map((entry) => entry.id));
      const lines = treeLines(ctx.sessionManager.getTree(), onBranch);
      if (lines.length === 0) return void ctx.ui.notify("This session has no message yet.", "info");
      const options = distinctOptions(lines.map((one) => one.line));
      const picked = await ctx.ui.select("Go back to a message", options);
      const at = picked === undefined ? -1 : options.indexOf(picked);
      if (at >= 0) await ctx.navigateTree(lines[at]!.id);
    },
  });
}
