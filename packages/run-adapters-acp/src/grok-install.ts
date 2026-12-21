// Grok Build's install: its pinned binary, and the runtime the binary carries inside it, unpacked once and kept slim and
// read-only beside it. Written for AgentRun.
//
// Grok unpacks its runtime (its agent host's program, Node, Deno, a sandbox worker, skills) into `~/.grok/runtime/<hash>`
// on its first run, and at every start checks that folder against its `.unpacked` list (each file's size and mtime),
// unpacking again where one differs. GROK_AGENT_HOST_RUNTIME_DIR points it at a folder laid already: on a read-only one
// nothing is unpacked, and a folder that differs from its list fails the start. An install:
//  1. checks the binary against the pin, and copies it to `<into>/grok`;
//  2. runs it once (`agent-host run --help`) with a HOME of its own and every proxy variable on a dead loopback port,
//     which unpacks the runtime and sends nothing;
//  3. drops what the recipe never runs (GROK_RUNTIME_DROPPED): Deno (never started with GROK_WORKFLOWS=0), the sandbox
//     worker, skills, workflows, the tree chunker, rg and the PDF workers;
//  4. makes node/bin/node a link to this host's Node, and rewrites `.unpacked` to the files left, the link's line with
//     its target's size and mtime, and SHA256SUMS to the files left but Node;
//  5. checks what is left against the pin (grokRuntimeDigest), and moves it to `<into>/runtime/<hash>`, read-only.
// Before each start the adapter checks the same digest, and that the link still names this host's Node as it was
// (checkGrokRuntime): a Node updated since needs the install again.
import { spawn } from "node:child_process";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ACP_CODES } from "./facts.js";
import type { GrokRelease } from "./grok-facts.js";
import { AcpBinaryRefused, treeDigest, verifyPinnedBinaryAsync } from "./pinned-binary.js";

/** What an install drops from the unpacked runtime, by path in it; a name ending in `*` is every name it starts. */
export const GROK_RUNTIME_DROPPED: readonly string[] = Object.freeze(["deno", "cursor-worker", "host-dist/skills", "host-dist/grok-skills", "host-dist/workflows", "host-dist/bin/rg", "host-dist/bin/pdf-worker.js", "host-dist/bin/pdf.worker.mjs", "host-dist/bin/tree-chunk-napi.*"]);

/** The runtime's Node, by path in it: a link to the host's. */
const NODE = "node/bin/node";
const LIST = ".unpacked";
const SUMS = "SHA256SUMS";
/** How long the unpack may take. */
const UNPACK_MS = 180_000;

/** The digest of an installed runtime (treeDigest): every file but `.unpacked`, whose times are the install's, and the
 *  Node link, which checkGrokRuntime reads. */
export const grokRuntimeDigest = (dir: string): Promise<string> => treeDigest(dir, new Set([LIST, NODE]));

/** The `.unpacked` line for `path` in `dir`: its size and its mtime in nanoseconds, a link's target's. */
async function listed(dir: string, path: string): Promise<string> {
  const s = await stat(join(dir, path), { bigint: true });
  return `${s.size} ${s.mtimeNs} ${path}`;
}

/** Refuses the runtime at `dir` (`<install>/runtime/<hash>`) unless it is the pinned one and its Node link names `node`
 *  as it was installed. Never runs anything in it. */
export async function checkGrokRuntime(dir: string, release: GrokRelease, node: string): Promise<void> {
  if (!release.runtime) throw new AcpBinaryRefused(ACP_CODES.binaryUnpinned, "no runtime is pinned for Grok Build on this platform");
  let found: string;
  let target: string;
  let line: string;
  let list: string;
  try {
    found = await grokRuntimeDigest(dir);
    target = await readlink(join(dir, NODE));
    [line, list] = await Promise.all([listed(dir, NODE), readFile(join(dir, LIST), "utf8")]);
  } catch (error) {
    throw new AcpBinaryRefused(ACP_CODES.binaryUnreadable, `Grok Build's runtime at ${dir} cannot be read (${String((error as NodeJS.ErrnoException)?.code ?? (error as Error)?.message ?? error)})`);
  }
  if (found !== release.runtime.treeSha256) throw new AcpBinaryRefused(ACP_CODES.binaryMismatch, `Grok Build's runtime at ${dir} has the tree sha256 ${found}, and the pin is ${release.runtime.treeSha256}: one of its files changed since it was installed`);
  if (target !== (await realpath(node))) throw new AcpBinaryRefused(ACP_CODES.binaryMismatch, `Grok Build's runtime runs ${target}, and this host's Node is ${node}: install it again`);
  if (!list.split("\n").includes(line)) throw new AcpBinaryRefused(ACP_CODES.binaryMismatch, `this host's Node at ${target} changed since Grok Build's runtime was installed: install it again`);
}

/** Runs `binary` once to unpack its runtime into `home`, with nothing to reach: every proxy variable on a dead port. */
function unpack(binary: string, home: string): Promise<void> {
  const dead = "http://127.0.0.1:9";
  const env = { PATH: "/usr/bin:/bin", HOME: home, LANG: "C.UTF-8", GROK_DISABLE_AUTOUPDATER: "1", HTTPS_PROXY: dead, HTTP_PROXY: dead, https_proxy: dead, http_proxy: dead, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" };
  return new Promise((resolve, reject) => {
    const child = spawn(binary, ["agent-host", "run", "--help"], { cwd: home, env, stdio: "ignore", timeout: UNPACK_MS, killSignal: "SIGKILL" });
    child.once("error", reject);
    child.once("exit", (code, signal) => (code === 0 ? resolve() : reject(new Error(`acp: Grok Build's unpack ended with ${signal ?? `exit ${code}`}`))));
  });
}

/** Every file and folder under `dir`, made read-only. */
async function sealTree(dir: string): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await sealTree(path);
    else if (entry.isFile()) await chmod(path, (await lstat(path)).mode & 0o555);
  }
  await chmod(dir, 0o555);
}

export interface GrokInstallOptions {
  /** The downloaded binary: checked against `release` before it runs. */
  binary: string;
  /** The pinned release for this platform. */
  release: GrokRelease;
  /** Where the install goes: `<into>/grok` and `<into>/runtime/<hash>`. Must hold neither yet. */
  into: string;
  /** The Node the runtime runs on: default the one running this. */
  node?: string;
}

/** Lays Grok Build at `into` from its downloaded binary: the binary, and its runtime unpacked, slimmed and checked
 *  against the pin, read-only. Returns the binary's path and the runtime folder GROK_AGENT_HOST_RUNTIME_DIR names. */
export async function installGrok(options: GrokInstallOptions): Promise<{ binary: string; runtime: string }> {
  const { release } = options;
  if (!release.runtime) throw new AcpBinaryRefused(ACP_CODES.binaryUnpinned, "no runtime is pinned for Grok Build on this platform");
  await verifyPinnedBinaryAsync(options.binary, release.sha256);
  const node = await realpath(options.node ?? process.execPath);
  // Unpacked beside its place, on the same file system: moved there whole, every file's mtime as `.unpacked` lists it.
  await mkdir(options.into, { recursive: true });
  const scratch = await mkdtemp(join(options.into, ".unpack-"));
  try {
    const binary = join(scratch, "grok");
    await copyFile(options.binary, binary);
    await chmod(binary, 0o500);
    // The copy is the file that runs: checked again, so nothing swapped in between the check and the run.
    await verifyPinnedBinaryAsync(binary, release.sha256);
    const home = join(scratch, "home");
    await mkdir(home, { mode: 0o700 });
    await unpack(binary, home);
    const dir = join(home, ".grok", "runtime", release.runtime.hash);
    for (const path of GROK_RUNTIME_DROPPED) {
      if (!path.endsWith("*")) await rm(join(dir, path), { recursive: true, force: true });
      else {
        const [parent, start] = [path.slice(0, path.lastIndexOf("/")), path.slice(path.lastIndexOf("/") + 1, -1)];
        for (const name of await readdir(join(dir, parent))) if (name.startsWith(start)) await rm(join(dir, parent, name), { recursive: true, force: true });
      }
    }
    await rm(join(dir, NODE));
    await symlink(node, join(dir, NODE));
    const kept = async (path: string) => !!(await lstat(join(dir, path)).catch(() => undefined));
    const lines: string[] = [];
    for (const line of (await readFile(join(dir, LIST), "utf8")).split("\n")) {
      const path = line.split(" ").slice(2).join(" ");
      if (path === NODE) lines.push(await listed(dir, NODE));
      else if (path && (await kept(path))) lines.push(line);
    }
    await writeFile(join(dir, LIST), `${lines.join("\n")}\n`);
    const sums: string[] = [];
    for (const line of (await readFile(join(dir, SUMS), "utf8")).split("\n")) {
      const path = line.slice(line.indexOf("  ") + 2).replace(/^\.\//, "");
      if (line && path !== NODE && (await kept(path))) sums.push(line);
    }
    await writeFile(join(dir, SUMS), `${sums.join("\n")}\n`);
    const found = await grokRuntimeDigest(dir);
    if (found !== release.runtime.treeSha256) throw new AcpBinaryRefused(ACP_CODES.binaryMismatch, `Grok Build's runtime unpacked to the tree sha256 ${found}, and the pin is ${release.runtime.treeSha256}`);
    const runtime = join(options.into, "runtime");
    await mkdir(runtime);
    await rename(dir, join(runtime, release.runtime.hash));
    await rename(binary, join(options.into, "grok"));
    await chmod(join(options.into, "grok"), 0o555);
    await sealTree(runtime);
    return { binary: join(options.into, "grok"), runtime };
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}
