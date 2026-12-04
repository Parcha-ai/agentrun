// EXPERIMENTAL (a pane, AGENTRUN_EXPERIMENTAL_CODEX_TUI=1): the runner-side jail every pane CLI runs in. A pane's CLI
// (Codex's app-server, pi, Claude Code, agy) is a program of its own on the runner, and a CLI reads files by its own
// features as well as through its tools: Claude Code's `@/path` mention reads the file named and sends its text to the
// model. Run as the runner's user, such a read reaches whatever the runner can: other runs' folders, the runner's data,
// `/proc/<runner>/environ` (the runner's keys). So the CLI never runs as the runner does: bubblewrap starts it in
// namespaces of its own (user, pid, mount, ipc, uts, cgroup), where
//   - the filesystem is a fresh root holding only the system's programs and libraries (/usr, read-only), the few /etc
//     files a program needs to resolve names and check certificates, the CLI's own install and the server's code
//     (read-only: no secret is in either), and the folders the pane gives it to write (its home, its working folder);
//   - /proc is the jail's own: the CLI sees its own processes alone, never the runner's;
//   - the environment is the driver's (each driver builds its CLI's environment whole, never from the runner's);
//   - every mount is nosuid (bubblewrap's), so no file capability or setuid bit counts inside;
//   - its host name is its own (pane-<random>), never the runner's.
// The network is the runner's: the CLI reaches its model proxy, the tool bridge and its MCP servers on the runner's
// loopback, each behind a token of its own. A CLI that can reach the network can reach what the runner can.
//
// There is no switch to turn the jail off. A runner where the jail can't start (no bubblewrap, or a kernel or container
// that doesn't let an unprivileged user make a user namespace) refuses every pane with PANE_JAIL_UNAVAILABLE.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** The error code of a pane refused because its CLI can't be jailed on this runner. */
export const PANE_JAIL_UNAVAILABLE = "pane_isolation_unavailable";

export class PaneJailUnavailable extends Error {
  readonly code = PANE_JAIL_UNAVAILABLE;
}

/** A program to start: the CLI, its arguments, its working folder and its whole environment. */
export type JailProgram = { readonly file: string; readonly args: readonly string[]; readonly cwd: string; readonly env: Readonly<Record<string, string>> };

/** What the jail shows the CLI beside the system's files: what it may read (its install, the pane's own files), what it may
 *  write (its home, its working folder). Each at the same path as on the runner, so no path in its arguments changes. */
export type JailMounts = { readonly read: readonly string[]; readonly write: readonly string[] };

/** The /etc files a program needs (names, certificates, users, time zone, the alternatives /usr/bin links through). None
 *  holds a secret: the shadow file, the runner's own configuration and its keys are never here. */
const ETC = ["/etc/ssl", "/etc/ca-certificates", "/etc/pki", "/etc/resolv.conf", "/etc/hosts", "/etc/nsswitch.conf", "/etc/passwd", "/etc/group", "/etc/localtime", "/etc/alternatives", "/etc/ld.so.cache"];
/** The root's links into /usr on a merged-/usr system (a folder of its own on another). */
const ROOT_LINKS = ["/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32"];

/** bubblewrap's options for the namespaces and the root every jail has. */
function base(): string[] {
  // A host name of its own for each jail: a CLI keys what its other processes started by host and pid (Claude Code's
  // fullscreen start, say), and every jail's pids are the same few, so jails that shared a name would read each other's
  // live starts as their own dead ones. Never the runner's name.
  const args = ["--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup-try", "--hostname", `pane-${randomBytes(4).toString("hex")}`, "--die-with-parent", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--ro-bind", "/usr", "/usr"];
  for (const path of ROOT_LINKS) {
    let link: string | undefined;
    try {
      link = lstatSync(path).isSymbolicLink() ? readlinkSync(path) : undefined;
    } catch {
      continue;
    }
    args.push(...(link !== undefined ? ["--symlink", link, path] : ["--ro-bind", path, path]));
  }
  for (const path of ETC) args.push("--ro-bind-try", path, path);
  return args;
}

/** The install a CLI's binary is part of: the npm package it is in (the folder under its last node_modules, a scoped
 *  package's two), whose binary may run files beside it; else the binary's own folder. */
export function installOf(file: string): string {
  const real = realpathSync(file);
  const parts = real.split(sep);
  const at = parts.lastIndexOf("node_modules");
  if (at < 0 || at + 1 >= parts.length - 1) return dirname(real);
  const depth = parts[at + 1]!.startsWith("@") ? 3 : 2;
  return at + depth < parts.length ? parts.slice(0, at + depth).join(sep) : dirname(real);
}

/** This server's code, which a jailed program of its own runs (the bridge's shell, pi and its extension): node itself,
 *  and the folders its packages are in. A workspace (the image's /opt/agentrun, a checkout) shows its node_modules and
 *  packages alone, never its root, where a checkout may keep a .env; an installed package shows the node_modules it is
 *  in. */
let code: string[] | undefined;
export function serverCode(): string[] {
  return (code ??= findServerCode());
}

function findServerCode(): string[] {
  const serve = fileURLToPath(new URL("../../", import.meta.url));
  for (let dir = serve; dir !== dirname(dir); dir = dirname(dir)) {
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) return [process.execPath, ...["node_modules", "packages"].map((name) => join(dir, name)).filter((path) => existsSync(path))];
    if (basename(dir) === "node_modules") return [process.execPath, dir];
  }
  return [process.execPath, serve];
}

/** The bubblewrap command that runs `program` in its jail, `mounts` shown to it, with the install of its binary
 *  (installOf) and the server's code (serverCode: the bridge's shell is the server's, and a CLI of the server's own runs
 *  on it). A read path that is a link is shown at its own path, its target's content under it. Writes come last: a
 *  folder to write inside one to read stays writable. */
export function jailed(program: JailProgram, mounts: JailMounts, bwrap = "bwrap"): JailProgram {
  const args = base();
  const read = new Set([...serverCode(), installOf(program.file), program.file, ...mounts.read]);
  for (const path of read) args.push("--ro-bind", realpathSync(path), path);
  for (const path of new Set(mounts.write)) args.push("--bind", path, path);
  args.push("--chdir", program.cwd, "--", program.file, ...program.args);
  return { file: bwrap, args, cwd: program.cwd, env: program.env };
}

const ready = new Map<string, Promise<void>>();

/** Whether a jail starts on this runner: once per process (and bubblewrap), a jailed shell that must see its own /proc
 *  alone. Throws PaneJailUnavailable, with bubblewrap's own words, when it doesn't; the next call tries again. */
export function paneJailReady(bwrap = "bwrap"): Promise<void> {
  const known = ready.get(bwrap);
  if (known) return known;
  const probing = new Promise<void>((resolve, reject) => {
    // The jail's processes alone in its /proc: bubblewrap's init and this shell (a few at most), never the runner's.
    const probe = jailed({ file: "/bin/sh", args: ["-c", 'set -- /proc/[0-9]*; [ "$#" -le 3 ] || { echo "the jail sees $# processes: not a pid namespace of its own" >&2; exit 7; }'], cwd: "/", env: { PATH: "/usr/bin:/bin" } }, { read: [], write: [] }, bwrap);
    execFile(probe.file, [...probe.args], { env: { ...probe.env }, timeout: 20_000 }, (error, _stdout, stderr) => {
      if (!error) return resolve();
      const said = String(stderr || error.message).trim().split("\n").slice(-2).join(" ");
      reject(new PaneJailUnavailable(`A pane's CLI runs in a jail of its own on the runner (bubblewrap, in an unprivileged user namespace), and it can't start on this runner: ${said}. Install bubblewrap and allow unprivileged user namespaces (packages/serve/README.md, "Panes").`));
    });
  }).catch((error: unknown) => {
    ready.delete(bwrap);
    throw error;
  });
  ready.set(bwrap, probing);
  return probing;
}

const commOf = (pid: number): string | undefined => {
  try {
    return readFileSync(`/proc/${pid}/comm`, "utf8").trim();
  } catch {
    return undefined;
  }
};

/** The processes a jail runs (bubblewrap's own excepted), the CLI first, by the runner's pids: none when `pid` is not
 *  a jail's bubblewrap. */
export function jailedProcesses(pid: number): number[] {
  if (commOf(pid) !== "bwrap") return [];
  const found: number[] = [];
  const walk = (parent: number) => {
    let tasks: string[] = [];
    try {
      tasks = readdirSync(`/proc/${parent}/task`);
    } catch {
      return;
    }
    for (const task of tasks) {
      let children: number[] = [];
      try {
        children = readFileSync(`/proc/${parent}/task/${task}/children`, "utf8").split(" ").filter(Boolean).map(Number);
      } catch {}
      for (const child of children) {
        if (commOf(child) !== "bwrap") found.push(child);
        walk(child);
      }
    }
  };
  walk(pid);
  return found;
}

/** A stop's signal to a jailed CLI: to the processes in the jail, so the CLI ends as it would outside one (bubblewrap
 *  signalled would die, and take the CLI with it by SIGKILL, --die-with-parent). False when `pid` runs no jail, or its
 *  jail no process: the caller signals `pid` itself. */
export function signalJailed(pid: number | undefined, signal: NodeJS.Signals): boolean {
  if (pid === undefined) return false;
  const inside = jailedProcesses(pid);
  for (const one of inside) {
    try {
      process.kill(one, signal);
    } catch {}
  }
  return inside.length > 0;
}
