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
//  4. rewrites `.unpacked` and SHA256SUMS to the files left;
//  5. checks its own Node against the pin, then everything left (grokRuntimeDigest), and moves it to
//     `<into>/runtime/<hash>`, read-only: Node 0555, every other file 0444, every folder 0555.
// Before each start the adapter checks the same digest, and every file `.unpacked` lists against it (checkGrokRuntime).
import { spawn } from "node:child_process";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join, resolve as absolute } from "node:path";
import { ACP_CODES } from "./facts.js";
import type { GrokRelease } from "./grok-facts.js";
import { AcpBinaryRefused, treeDigest, verifyPinnedBinaryAsync } from "./pinned-binary.js";

/** What an install drops from the unpacked runtime, by path in it; a name ending in `*` is every name it starts. */
export const GROK_RUNTIME_DROPPED: readonly string[] = Object.freeze(["deno", "cursor-worker", "host-dist/skills", "host-dist/grok-skills", "host-dist/workflows", "host-dist/bin/rg", "host-dist/bin/pdf-worker.js", "host-dist/bin/pdf.worker.mjs", "host-dist/bin/tree-chunk-napi.*"]);

/** The runtime's own Node, by path in it: the one program in it. */
const NODE = "node/bin/node";
const LIST = ".unpacked";
const SUMS = "SHA256SUMS";
/** How long the unpack may take. */
const UNPACK_MS = 180_000;

/** The digest of an installed runtime (treeDigest): every file, its Node among them, but `.unpacked`, whose times are
 *  the install's and which checkGrokRuntime reads. */
export const grokRuntimeDigest = (dir: string): Promise<string> => treeDigest(dir, new Set([LIST]));

/** Refuses the runtime at `dir` (`<install>/runtime/<hash>`) unless it is the pinned one, each file its `.unpacked`
 *  lists at the size and mtime listed (where one differs, Grok would unpack again, into a folder it can't write). Never
 *  runs anything in it. */
export async function checkGrokRuntime(dir: string, release: GrokRelease): Promise<void> {
  if (!release.runtime) throw new AcpBinaryRefused(ACP_CODES.binaryUnpinned, "no runtime is pinned for Grok Build on this platform");
  let found: string;
  let stale: string | undefined;
  try {
    found = await grokRuntimeDigest(dir);
    for (const line of (await readFile(join(dir, LIST), "utf8")).split("\n").filter(Boolean)) {
      const [size, mtime, ...rest] = line.split(" ");
      const s = await stat(join(dir, rest.join(" ")), { bigint: true }).catch(() => undefined);
      if (!s || `${s.size}` !== size || `${s.mtimeNs}` !== mtime) stale ??= rest.join(" ");
    }
  } catch (error) {
    throw new AcpBinaryRefused(ACP_CODES.binaryUnreadable, `Grok Build's runtime at ${dir} cannot be read (${String((error as NodeJS.ErrnoException)?.code ?? (error as Error)?.message ?? error)})`);
  }
  if (found !== release.runtime.treeSha256) throw new AcpBinaryRefused(ACP_CODES.binaryMismatch, `Grok Build's runtime at ${dir} has the tree sha256 ${found}, and the pin is ${release.runtime.treeSha256}: one of its files changed since it was installed`);
  if (stale !== undefined) throw new AcpBinaryRefused(ACP_CODES.binaryMismatch, `Grok Build's runtime at ${dir} holds ${stale} at another size or time than its list says: install it again`);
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

/** Every file and folder under `dir`, made read-only: `program` 0555, every other file 0444 (an addon is loaded, never
 *  run), every folder 0555. */
async function sealTree(dir: string, program: string): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await sealTree(path, program);
    else if (entry.isFile()) await chmod(path, path === program ? 0o555 : 0o444);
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
}

/** Lays Grok Build at `into` from its downloaded binary: the binary, and its runtime unpacked, slimmed and checked
 *  against the pin, read-only. Returns the binary's path and the runtime folder GROK_AGENT_HOST_RUNTIME_DIR names. */
export async function installGrok(options: GrokInstallOptions): Promise<{ binary: string; runtime: string }> {
  const { release } = options;
  if (!release.runtime) throw new AcpBinaryRefused(ACP_CODES.binaryUnpinned, "no runtime is pinned for Grok Build on this platform");
  await verifyPinnedBinaryAsync(options.binary, release.sha256);
  // Whole paths: the binary is run from a folder of its own, where a relative one names nothing.
  const into = absolute(options.into);
  // Unpacked beside its place, on the same file system: moved there whole, every file's mtime as `.unpacked` lists it.
  await mkdir(into, { recursive: true });
  const scratch = await mkdtemp(join(into, ".unpack-"));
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
    const kept = async (path: string) => !!(await lstat(join(dir, path)).catch(() => undefined));
    // Each file the list keeps is set to its time's whole second, and listed so: a copy that keeps times to the second
    // (an image's layers, `cp -p`) keeps the install as its list says, where one that drops nanoseconds would not.
    const lines: string[] = [];
    for (const line of (await readFile(join(dir, LIST), "utf8")).split("\n")) {
      const path = line.split(" ").slice(2).join(" ");
      if (!path || !(await kept(path))) continue;
      const at = join(dir, path);
      const seconds = Number((await stat(at, { bigint: true })).mtimeNs / 1_000_000_000n);
      await utimes(at, seconds, seconds);
      const { size, mtimeNs } = await stat(at, { bigint: true });
      lines.push(`${size} ${mtimeNs} ${path}`);
    }
    await writeFile(join(dir, LIST), `${lines.join("\n")}\n`);
    const sums: string[] = [];
    for (const line of (await readFile(join(dir, SUMS), "utf8")).split("\n")) {
      const path = line.slice(line.indexOf("  ") + 2).replace(/^\.\//, "");
      if (line && (await kept(path))) sums.push(line);
    }
    await writeFile(join(dir, SUMS), `${sums.join("\n")}\n`);
    await verifyPinnedBinaryAsync(join(dir, NODE), release.runtime.nodeSha256);
    const found = await grokRuntimeDigest(dir);
    if (found !== release.runtime.treeSha256) throw new AcpBinaryRefused(ACP_CODES.binaryMismatch, `Grok Build's runtime unpacked to the tree sha256 ${found}, and the pin is ${release.runtime.treeSha256}`);
    const runtime = join(into, "runtime");
    await mkdir(runtime);
    await rename(dir, join(runtime, release.runtime.hash));
    await rename(binary, join(into, "grok"));
    await chmod(join(into, "grok"), 0o555);
    await sealTree(runtime, join(runtime, release.runtime.hash, NODE));
    return { binary: join(into, "grok"), runtime };
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}
