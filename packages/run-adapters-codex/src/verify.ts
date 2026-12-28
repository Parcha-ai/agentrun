// The installed Codex checked against the pins (src/versions.ts) before anything runs, with the typed errors a host maps
// to a run's failure line. Written for AgentRun.
import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { env } from "node:process";
import { type BinaryProbe, binaryIdentity, checkedOnce, checkedOnceAsync, keepPassed } from "@parcha/agentrun-kernel/host";
import { codexTarget, findCodex } from "./binary.js";
import { hostWrapperOf } from "./host-jail.js";
import { CODE_MODE_HOST_SHA256, CODE_MODE_HOST_WRAPPER_SHA256, CODEX_BINARY_SHA256, CODEX_VERSION, CodexNotInstalled, CodexPinMismatch } from "./versions.js";

export interface CodexPins {
  /** The release `codex --version` must report. */
  version: string;
  /** The binary's sha256; unchecked when undefined (a target the pins do not list). */
  sha256?: string;
  /** The platform package's version (`<version>-<platform>`), when the binary came from one. */
  packageVersion?: string;
  /** The code-mode host's sha256 (CODE_MODE_HOST_SHA256), checked wherever Codex finds it (codeModeHostOf). Undefined
   *  (a target the pins do not list) refuses the binary: no host Codex would run is unchecked. `null` leaves the host
   *  unchecked, for a caller that names its own pins and runs no code-mode model. */
  hostSha256?: string | null;
}

/** How the check goes. `start: false`: Codex is never started, so no `--version`: for a process that may start Codex only
 *  in its jail (host/egress.ts). The pinned sha256 says the version then, and a binary with none pinned is refused. */
export interface CodexCheck {
  readonly start?: boolean;
}

/** The pins for this platform's binary. */
export function codexPins(target = codexTarget()): CodexPins {
  return { version: CODEX_VERSION, sha256: target ? CODEX_BINARY_SHA256[target.target] : undefined, packageVersion: target ? `${CODEX_VERSION}-${target.pkg}` : undefined, hostSha256: target ? CODE_MODE_HOST_SHA256[target.target] : undefined };
}

const HOST = "codex-code-mode-host";
const isFile = (path: string): boolean => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};
/** The folder Codex at `codex` runs from: its real path's, as Codex reads its own executable (current_exe), so a link to
 *  Codex leads to the folder of the file it links to. */
const exeOf = (codex: string): string => {
  try {
    return realpathSync(codex);
  } catch {
    return codex;
  }
};

/** The code-mode host Codex at `codex` runs, as Codex finds it (codex-rs install-context, code_mode_host_program), from
 *  its own executable's real path: in its package's layout (a codex-package.json in the folder above its own), the
 *  package's `codex-resources/codex-code-mode-host` when that is a file; else, and with no codex-package.json, the
 *  `codex-code-mode-host` beside Codex. */
export function codeModeHostOf(codex: string): string {
  const exe = exeOf(codex);
  const pkg = dirname(dirname(exe));
  const resources = join(pkg, "codex-resources", HOST);
  return isFile(join(pkg, "codex-package.json")) && isFile(resources) ? resources : join(dirname(exe), HOST);
}

/** Every code-mode host by Codex at `codex` that is there: the one it runs (codeModeHostOf) first, then the other place
 *  it could look, so a host there is held to the pin too and no reading of Codex's rule leaves one unchecked. */
function codeModeHostsOf(codex: string): string[] {
  const runs = codeModeHostOf(codex);
  const exe = exeOf(codex);
  const others = [join(dirname(exe), HOST), join(dirname(dirname(exe)), "codex-resources", HOST)].filter((each) => each !== runs && isFile(each));
  return [runs, ...others];
}

/** What the check of the binary at `path` against `pins` is kept by, besides the binary itself: the pins, and each
 *  code-mode host as the file it is now, so a host changed or swapped after a check that passed is checked again. */
function checkKey(path: string, pins: CodexPins): string {
  if (!pins.hostSha256) return JSON.stringify(pins);
  const hosts = codeModeHostsOf(resolve(path)).map((host) => {
    try {
      const st = statSync(host, { bigint: true });
      return [host, st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(":");
    } catch {
      return `${host}:none`;
    }
  });
  return JSON.stringify({ pins, hosts });
}

/**
 * The binary at `found.path` checked against `pins`, in order: the platform package's version, the binary's sha256,
 * the sha256 of each code-mode host it could run (codeModeHostOf, from its real path; none pinned for the platform is a
 * refusal), then the version it reports. Returns the path, or the typed error (not thrown) naming the pin, what was expected and
 * what was found. No path, or a binary that cannot be read or run, is `CodexNotInstalled`. The path is made absolute
 * first, from this process's working directory, and that is the one checked and returned: a session starts the binary
 * from its own directory, where a relative `CODEX_BIN` names nothing. The sha256 is read a chunk at a time, never the
 * whole binary in memory, and a check that passed holds for this process while the binary and each code-mode host stay
 * the same files, unchanged (the kernel's checkedOnce, keyed by the hosts too): a host that checks it for each model it resolves, and a run's process that makes its
 * adapter, check it once. Its reads hold the event loop: a host checks with verifyCodexBinaryAsync first.
 */
export function verifyCodexBinary(found: { path: string; packageVersion?: string } | undefined, pins: CodexPins = codexPins(), how: CodexCheck = {}): { path: string } | CodexPinMismatch | CodexNotInstalled {
  const at = located(found, pins);
  return at instanceof Error ? at : checkedOnce(at.path, checkKey(at.path, pins), () => checkBinary(at.path, pins, how), passed);
}

/** verifyCodexBinary without holding the event loop (the kernel's checkedOnceAsync), its pass kept for it too. */
export async function verifyCodexBinaryAsync(found: { path: string; packageVersion?: string } | undefined, pins: CodexPins = codexPins(), how: CodexCheck = {}): Promise<{ path: string } | CodexPinMismatch | CodexNotInstalled> {
  const at = located(found, pins);
  return at instanceof Error ? at : checkedOnceAsync(at.path, checkKey(at.path, pins), () => checkBinary(at.path, pins, how), passed);
}

const passed = (result: { path: string } | Error): boolean => !(result instanceof Error);

/** Whether a pass of a check against `pins` may be handed to another process: only where the binary's sha256 is pinned
 *  and so is its code-mode host's (not unpinned, which refuses the binary, and not `null`, which leaves the host
 *  unchecked), each as a digest that is not empty: the check skips the binary's hash for an empty sha256, so a pass
 *  then would rest on `--version` alone. Elsewhere each process runs the check itself. */
const vouchable = (pins: CodexPins): boolean =>
  typeof pins.sha256 === "string" && pins.sha256.length > 0 && typeof pins.hostSha256 === "string" && pins.hostSha256.length > 0;

/** A host's check of Codex at `found` (verifyCodexBinaryAsync: its sha256 and each code-mode host's, then
 *  `codex --version`) for a process of its own to keep (keepCodexBinaryVouch): the binary's identity under the check's key
 *  (the kernel's binaryIdentity: path, device, inode, size, change times; the key holds the pins and each code-mode host
 *  as the file it is, checkKey) when the check passed and the binary and its hosts are the same files after it as
 *  before. As claude-agent's claudeAgentCliVouch. Undefined where the check failed, a file changed during it, or the pins
 *  are not vouchable (no binary sha256, or a host unpinned or unchecked): there each process checks Codex itself. */
export async function codexBinaryVouch(found: { path: string; packageVersion?: string } | undefined, pins: CodexPins = codexPins(), how: CodexCheck = {}): Promise<string | undefined> {
  if (!vouchable(pins)) return undefined;
  const at = located(found, pins);
  if (at instanceof Error) return undefined;
  const before = binaryIdentity(at.path, checkKey(at.path, pins));
  if (before === undefined) return undefined;
  const result = await verifyCodexBinaryAsync(found, pins, how);
  return !(result instanceof Error) && binaryIdentity(at.path, checkKey(at.path, pins)) === before ? before : undefined;
}

/** A host's codexBinaryVouch of Codex at `found`, kept in this process: verifyCodexBinary and verifyCodexBinaryAsync
 *  answer its pass at once, with no read and no `--version`, while the binary and each code-mode host are the files the
 *  host checked (the key is taken again here, from the hosts as they are now). False, and nothing kept, when any of
 *  them is not that file now, the pass is not one, or the pins are not vouchable: the check then runs here as before. */
export function keepCodexBinaryVouch(found: { path: string; packageVersion?: string } | undefined, vouch: unknown, pins: CodexPins = codexPins()): boolean {
  if (!vouchable(pins) || typeof vouch !== "string") return false;
  const at = located(found, pins);
  if (at instanceof Error) return false;
  return keepPassed(at.path, checkKey(at.path, pins), vouch, { path: at.path });
}

/** The absolute path of `found`, there and of the pinned package's version; or why not. */
function located(found: { path: string; packageVersion?: string } | undefined, pins: CodexPins): { path: string } | CodexPinMismatch | CodexNotInstalled {
  if (!found) return new CodexNotInstalled("no Codex binary found for this platform, and CODEX_BIN is not set");
  const path = resolve(found.path);
  if (!existsSync(path)) return new CodexNotInstalled(`no file at ${path}`);
  if (pins.packageVersion && found.packageVersion !== undefined && found.packageVersion !== pins.packageVersion) {
    return new CodexPinMismatch("package_version", pins.packageVersion, found.packageVersion, path);
  }
  return { path };
}

/** The binary at `path` (absolute, there) against `pins`' sha256 and version, as the steps it reads (the kernel's
 *  BinaryCheck). */
function* checkBinary(path: string, pins: CodexPins, { start = true }: CodexCheck): Generator<BinaryProbe, { path: string } | CodexPinMismatch | CodexNotInstalled, string> {
  if (pins.sha256) {
    let sha256: string;
    try {
      sha256 = yield { kind: "sha256", path };
    } catch (error) {
      return new CodexNotInstalled(`${path} could not be read: ${String((error as Error)?.message ?? error).slice(0, 120)}`);
    }
    if (sha256 !== pins.sha256) return new CodexPinMismatch("binary_sha256", pins.sha256, sha256, path);
  }
  else if (!start) return new CodexPinMismatch("binary_sha256", "a pinned sha256", "unpinned on this platform", path);
  // No host pinned for this target: refused, since the host Codex would run is checked against nothing.
  if (pins.hostSha256 === undefined) return new CodexPinMismatch("code_mode_host_sha256", "a pinned sha256", "unpinned on this platform", codeModeHostOf(path));
  if (pins.hostSha256 !== null) {
    // In a package's layout, the file where Codex looks first (codex-resources/) may be the jail's wrapper instead
    // (host-jail.ts, its own pin), which runs the host in bin/: that one is then there and pinned.
    const wrapperAt = hostWrapperOf(exeOf(path));
    let wrapped = false;
    for (const host of codeModeHostsOf(path)) {
      let sha256: string;
      try {
        sha256 = yield { kind: "sha256", path: host };
      } catch (error) {
        return new CodexNotInstalled(`its code-mode host ${host} could not be read: ${String((error as Error)?.message ?? error).slice(0, 120)}`);
      }
      if (sha256 === CODE_MODE_HOST_WRAPPER_SHA256 && host === wrapperAt?.wrapper) {
        wrapped = true;
        continue;
      }
      if (sha256 !== pins.hostSha256) return new CodexPinMismatch("code_mode_host_sha256", pins.hostSha256, sha256, host);
    }
    if (wrapped && !isFile(wrapperAt!.host)) return new CodexNotInstalled(`its code-mode host's wrapper ${wrapperAt!.wrapper} runs ${wrapperAt!.host}, which is not there`);
  }
  if (!start) return { path };
  let reported: string;
  try {
    reported = (yield { kind: "run", path, args: ["--version"], env: { PATH: env.PATH ?? "/usr/bin:/bin" }, timeoutMs: 10_000 }).trim();
  } catch (error) {
    return new CodexNotInstalled(`${path} could not be run: ${String((error as Error)?.message ?? error).slice(0, 120)}`);
  }
  const version = /^codex-cli (\S+)$/.exec(reported)?.[1] ?? JSON.stringify(reported.slice(0, 60));
  if (version !== pins.version) return new CodexPinMismatch("version", pins.version, version, path);
  return { path };
}

/** This machine's Codex checked against the pins: its path, or the typed error thrown. */
export function verifyCodex(found = findCodex(), pins: CodexPins = codexPins(), how: CodexCheck = {}): { path: string } {
  const result = verifyCodexBinary(found, pins, how);
  if (result instanceof Error) throw result;
  return result;
}

/** verifyCodex without holding the event loop: what a host awaits before it makes the adapter, whose own check then
 *  answers from what this kept. */
export async function verifyCodexAsync(found = findCodex(), pins: CodexPins = codexPins(), how: CodexCheck = {}): Promise<{ path: string }> {
  const result = await verifyCodexBinaryAsync(found, pins, how);
  if (result instanceof Error) throw result;
  return result;
}
