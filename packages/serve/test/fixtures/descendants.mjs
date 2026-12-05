// What a test's own child processes hold, read from /proc (Linux): the environment of each descendant of this process
// whose command line or environment includes `match` (a process may retitle itself: pi does), and every file under a folder, for a test that asserts a secret reaches neither.
// Elsewhere than Linux there is no /proc: `descendantEnvs` answers undefined and the test skips that check.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The environment (NUL-separated text) of each descendant of this process whose command line or environment includes
 *  `match`; undefined where there is no /proc. */
export function descendantEnvs(match) {
  if (!existsSync("/proc/self/stat")) return undefined;
  const parent = new Map();
  const pids = readdirSync("/proc").filter((name) => /^\d+$/.test(name));
  for (const pid of pids) {
    try {
      // The parent pid is the field after the command's closing parenthesis and the state.
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      parent.set(pid, stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    } catch {}
  }
  const mine = (pid) => {
    for (let at = parent.get(pid), hops = 0; at && hops < 64; at = parent.get(at), hops++) if (at === String(process.pid)) return true;
    return false;
  };
  const envs = [];
  for (const pid of pids) {
    if (!mine(pid)) continue;
    try {
      const env = readFileSync(`/proc/${pid}/environ`, "utf8");
      if (readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(match) || env.includes(match)) envs.push(env);
    } catch {}
  }
  return envs;
}

/** Every regular file under `dir`, by path. */
export function filesUnder(dir) {
  const files = [];
  const walk = (at) => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) files.push(path);
    }
  };
  walk(dir);
  return files;
}
