// The operations of pi's own read, write, edit and bash tool definitions, run in a pane's sandbox through the pane's
// tool bridge in the runner (pane-bridge.ts), which runs each in the agent's sandbox (pi-box.ts) and streams its bytes
// back. The pane MCP server's file and shell tools are pi's definitions with these operations (pane-mcp.ts). The tools
// work in /workspace, the sandbox's folder.
import { readFileSync } from "node:fs";
import type { BashOperations, EditOperations, ReadOperations, WriteOperations } from "@earendil-works/pi-coding-agent";

/** The folder the tools work in: the sandbox's, the agent's workspace mounted there (codex-attach.ts BOX_CWD). */
export const CWD = "/workspace";
/** Where the runner's tool bridge answers, and the file its token is in (pane-bridge.ts). */
export const BRIDGE_ENV = "AGENTRUN_PANE_BRIDGE";
export const BRIDGE_TOKEN_ENV = "AGENTRUN_PANE_BRIDGE_TOKEN_FILE";

/** One call to the bridge at `path`: each piece of output (base64 bytes) as it comes to `onOutput`, then its last line's
 *  value. A failure is thrown with its words and, for a file's, Node's code (ENOENT), as a local call's would be. */
export async function bridgeCall<T>(path: string, body: unknown, signal: AbortSignal | undefined, onOutput: (data: Buffer) => void = () => {}, env: NodeJS.ProcessEnv = process.env): Promise<T> {
  const base = env[BRIDGE_ENV];
  const tokenFile = env[BRIDGE_TOKEN_ENV];
  if (!base || !tokenFile) throw new Error("these tools run in no pane: they have nowhere to run");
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

/** Identify JPEG, non-animated PNG, GIF, WebP or BMP from the leading bytes.
 * Return null for input the probe treats as text. */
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

/** Recognize a BMP header with consistent file size, pixel offset, planes and depth. */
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
