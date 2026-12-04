// A run's process is the subreaper of its own tree (prctl PR_SET_CHILD_SUBREAPER): a process whose parent exits is
// reparented to the run's process, never to init, so the run's processes are found by parent (memory-pressure.ts
// processesOf) though a daemon forked twice, or a tool's shell exited and left its job behind in a group with no leader.
// The kernel keeps it: no process of the run can take itself out of the tree, nor put itself into another run's (an
// env var or a file would be the run's own to write, and every run in process isolation shares the server's uid).
//
// Node can't call prctl, so the run's argv starts under a shim that sets it and execs the run's program in its place
// (the attribute holds across execve): perl's `syscall`, perl-base being in every Debian image (Essential) and on the
// CI and dev machines. Same pid, same process group and session, same file descriptors: nothing of the run changes but
// where its orphans go. An orphan that exits stays a zombie of the run's process until that exits (node waits for its
// own children alone): it holds no memory and is no ProcRow (procRows reads none for it).
import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";

/** The perl the shim runs under. */
export const SUBREAPER_PERL = "/usr/bin/perl";

/** prctl's syscall number on each architecture the runner runs on (asm/unistd.h; arm64's is asm-generic's). */
const PRCTL_SYSCALL: Readonly<Record<string, number>> = { x64: 157, arm64: 167 };

/** prctl's option that makes the caller its descendants' subreaper (linux/prctl.h). */
const PR_SET_CHILD_SUBREAPER = 36;

/** The variables perl reads as it starts, before its -e runs: PERL5OPT loads modules and sets switches, PERL5LIB and
 *  PERLLIB put directories ahead of its own. A runner's that set them would break the shim or run code in it, so the shim
 *  gets them under SHIM_ENV_PREFIX's names (subreaperEnv) and gives them back, as they were, to the run's program. */
export const PERL_STARTUP_ENV: readonly string[] = ["PERL5OPT", "PERL5LIB", "PERLLIB"];

/** Where subreaperEnv keeps a PERL_STARTUP_ENV variable for the shim to give back. */
export const SHIM_ENV_PREFIX = "AGENTRUN_SHIM_";

/** The shim: prctl(PR_SET_CHILD_SUBREAPER, 1) by its syscall number (the first argument), perl's startup variables given
 *  back to the run (subreaperEnv), then exec of the rest (the program by its path, its argv[0] as given); either failing
 *  ends it before the run starts, in its words. */
const SHIM = `syscall(shift @ARGV, ${PR_SET_CHILD_SUBREAPER}, 1, 0, 0, 0) == 0 or die "agentrun: the run's process could not be made its tree's subreaper: $!\\n"; for my $n (qw(${PERL_STARTUP_ENV.join(" ")})) { my $k = "${SHIM_ENV_PREFIX}$n"; $ENV{$n} = delete $ENV{$k} if exists $ENV{$k}; } exec { $ARGV[0] } @ARGV or die "agentrun: could not start the run's process: $!\\n";`;

/** The argv in front of a run's own (process isolation) that makes its process its tree's subreaper; undefined where
 *  there is none to make (not Linux, an architecture with no known prctl number, or no perl here), the run then started
 *  as it is (its orphans init's). */
export function subreaperPrefix({ platform = process.platform, arch = process.arch, perl = SUBREAPER_PERL, runnable = (path: string) => accessSync(path, constants.X_OK) }: { platform?: string; arch?: string; perl?: string; runnable?: (path: string) => void } = {}): string[] | undefined {
  const prctl = PRCTL_SYSCALL[arch];
  if (platform !== "linux" || prctl === undefined) return undefined;
  try {
    runnable(perl);
  } catch {
    return undefined;
  }
  return [perl, "-e", SHIM, String(prctl)];
}

/** `env` for a run's process started under the shim: perl's startup variables moved to SHIM_ENV_PREFIX's names (the shim
 *  gives them back), and any such name the runner had dropped, so the run's program gets exactly `env`. */
export function subreaperEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const name of Object.keys(out)) if (name.startsWith(SHIM_ENV_PREFIX)) delete out[name];
  for (const name of PERL_STARTUP_ENV) {
    const value = out[name];
    if (value === undefined) continue;
    delete out[name];
    out[`${SHIM_ENV_PREFIX}${name}`] = value;
  }
  return out;
}

/** How long the shim's probe may take before it counts as refused. */
const PROBE_MS = 10_000;

/** Whether `prefix` makes a process its tree's subreaper here: the shim run once in front of /bin/true, with none of perl's
 *  startup variables. A kernel or seccomp policy that refuses prctl ends every run's start under the shim, so a refusal
 *  is told once (its first line of stderr, or how it ended) and its runner starts runs without it. A host that refuses to
 *  start the probe at all (spawn throwing EPERM before any callback) is the same refusal, in the error's words: the
 *  promise never rejects, as each run's start awaits it. */
export function probeSubreaper(prefix: readonly string[], { env = process.env, run = execFile }: { env?: NodeJS.ProcessEnv; run?: typeof execFile } = {}): Promise<{ readonly ok: true } | { readonly ok: false; readonly why: string }> {
  const [program, ...args] = prefix;
  const clean: NodeJS.ProcessEnv = { ...env };
  for (const name of PERL_STARTUP_ENV) delete clean[name];
  return new Promise((resolve) => {
    try {
      run(program!, [...args, "/bin/true"], { env: clean, timeout: PROBE_MS, encoding: "utf8" }, (error, _stdout, stderr) => {
        if (!error) return resolve({ ok: true });
        const said = String(stderr ?? "").split("\n").find((line) => line.trim() !== "")?.trim();
        const how = (error as { code?: unknown; signal?: unknown }).signal ? `signal ${String((error as { signal?: unknown }).signal)}` : `status ${String((error as { code?: unknown }).code)}`;
        resolve({ ok: false, why: (said ?? how).slice(0, 300) });
      });
    } catch (error) {
      resolve({ ok: false, why: (error instanceof Error ? error.message : String(error)).slice(0, 300) });
    }
  });
}
