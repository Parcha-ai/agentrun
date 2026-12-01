#!/usr/bin/env node
// Runs one harness's host-isolation suite under strace, so its oracles can read every process the test starts:
//   node test/host-isolation/run.mjs <harness> [--control] [--out <dir>]
// The suite file is test/host-isolation/<harness>.test.mjs, run in this one traced process (node's test runner with no
// child per file). --control runs its positive control instead. The trace and each oracle's findings go to --out (a new
// folder in TMPDIR by default). Exit status: the suite's.
//
// On a CI runner of our own (HOST_ISO_SYSTEM=1, with passwordless sudo), the plant catalogue is also written to "/" and
// to each folder between it and the test's root, and listed for the suite; elsewhere those are left alone, as another
// process on a shared machine could load them.
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, parse } from "node:path";
import { fileURLToPath } from "node:url";
import { isMain } from "../../../../scripts/is-main.mjs";
import { projectPlants, writeMark } from "./plants.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const TRACED = "execve,execveat,open,openat,openat2,clone,clone3,fork,vfork";

/** `path`'s mode and owner, as `mode uid:gid`. */
const statMode = (path) => { const s = statSync(path); return `${(s.mode & 0o7777).toString(8)} ${s.uid}:${s.gid}`; };

/** Writes the catalogue to "/" and each folder above `base` with sudo; returns the file listing the plants and the
 *  folder their markers go to. */
export function plantSystem(base, out) {
  const { mark, markers } = writeMark(mkdtempSync(join(base, "host-iso-system-")));
  const dirs = [];
  for (let d = dirname(base); ; d = dirname(d)) {
    dirs.push(d);
    if (d === parse(d).root) break;
  }
  const plants = [];
  const staging = mkdtempSync(join(out, "system-"));
  for (const dir of dirs) {
    const tag = dir === "/" ? "root" : `sys${dir.replace(/[^a-z0-9]+/gi, "_")}`;
    for (const p of projectPlants(mark, tag)) {
      const at = join(staging, dir, p.path);
      mkdirSync(dirname(at), { recursive: true });
      writeFileSync(at, p.content, { mode: 0o644 });
      plants.push({ ...p, path: join(dir, p.path) });
    }
  }
  // Each plant installed alone, its missing folders made 0755: no folder that is already there, "/" first, takes the
  // staging copy's mode or owner (a copy of the staging folder onto "/" would make it 0700 and lock the runner out).
  const before = dirs.map((d) => statMode(d));
  for (const p of plants) {
    const put = spawnSync("sudo", ["install", "-D", "-m", "0644", join(staging, p.path), p.path], { stdio: "inherit" });
    if (put.status !== 0) throw new Error(`could not plant ${p.path} with sudo`);
  }
  const after = dirs.map((d) => statMode(d));
  const moved = dirs.map((d, i) => before[i] === after[i] ? "" : `${d}: ${before[i]} -> ${after[i]}`).filter(Boolean);
  if (moved.length) throw new Error(`planting changed a folder above the test's root: ${moved.join(", ")}`);
  const listed = join(out, "system-plants.json");
  writeFileSync(listed, JSON.stringify(plants));
  return { listed, markers };
}

export function main(argv) {
  const harness = argv.find((a) => !a.startsWith("--"));
  if (!harness) throw new Error("usage: run.mjs <harness> [--control] [--out <dir>]");
  const file = join(HERE, `${harness}.test.mjs`);
  if (!existsSync(file)) throw new Error(`no suite for harness ${harness}: ${file}`);
  const outAt = argv.indexOf("--out");
  const out = outAt >= 0 ? argv[outAt + 1] : mkdtempSync(join(tmpdir(), `host-iso-${harness}-`));
  mkdirSync(out, { recursive: true });
  const control = argv.includes("--control");
  const trace = join(out, `${harness}.${control ? "control" : "run"}.strace`);
  const base = realpathSync(process.env.HOST_ISO_ROOT ?? tmpdir());
  // The suite's output, the server's and its runners' among it, goes to a file the suite reads as the server-log sink
  // (sinks.mjs), and is printed here once the suite ends.
  const log = join(out, `${harness}.${control ? "control" : "run"}.out`);
  const env = { ...process.env, HOST_ISO_TRACE: trace, HOST_ISO_OUT: out, HOST_ISO_MODE: control ? "control" : "run", HOST_ISO_LOG: log };
  if (process.env.HOST_ISO_SYSTEM === "1") {
    const system = plantSystem(base, out);
    Object.assign(env, { HOST_ISO_SYSTEM_PLANTS: system.listed, HOST_ISO_SYSTEM_MARKERS: system.markers });
  }
  // A refusal suite (refusal.mjs) runs its servers on a test harness table, which harness-table.ts loads only in a test's
  // own child process (NODE_TEST_CONTEXT): it runs in one, still under this trace. Every other suite runs in this process.
  const isolation = /\brefusalSuite\(/.test(readFileSync(file, "utf8")) ? "process" : "none";
  const args = ["-f", "-qq", "-v", "-y", "-s", "4096", "-e", `trace=${TRACED}`, "-o", trace, "--", process.execPath, `--test-isolation=${isolation}`, "--test", "--test-reporter=spec", file];
  const fd = openSync(log, "w");
  const ran = spawnSync("strace", args, { stdio: ["ignore", fd, fd], env });
  closeSync(fd);
  process.stdout.write(readFileSync(log));
  if (ran.error) throw ran.error;
  console.log(`host-isolation ${harness}${control ? " (control)" : ""}: trace and findings in ${out}`);
  return ran.status ?? 1;
}

if (isMain(import.meta)) process.exitCode = main(process.argv.slice(2));
