#!/usr/bin/env node
// Times the import on a synthetic home (home.mjs), comparing builds or settings in alternating runs.
//
//   node bench/run.mjs --dir <dir> [--make] [--seed 1] [--sessions 200] [--median 160k] \
//     --arm base=<package entry>[,threads=N] --arm next=<package entry>[,threads=N] [--pairs 3] [--json]
//
// --make writes <dir>/home and <dir>/answers.json (the known answers) first; without it they must be there already.
// Each --arm is one build's entry (a package's dist/index.js) and, optionally, its thread count (default: the
// package's own). Each run is its own process. Runs alternate between the arms, in the reverse order every other
// round (A B, B A, ...), after one untimed read that warms the page cache. It prints each arm's median wall time, CPU
// time and peak RSS, and its ratio to the first arm, and exits 1 when any run's totals differ from the known answers
// or from another run's.
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DEFAULTS, makeHome } from "./home.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const run = promisify(execFile);
const usage = () => "node bench/run.mjs --dir <dir> [--make] [--seed N] [--sessions N] [--median SIZE] [--compressed SHARE] --arm NAME=ENTRY[,threads=N] ... [--pairs N] [--json]";
/** A bad argument: say which, and the usage, and exit 2. */
const bad = (why) => {
  process.stderr.write(`${why}\n${usage()}\n`);
  process.exit(2);
};
const size = (value) => {
  const m = /^(\d+(?:\.\d+)?)([kmg]?)$/i.exec(value);
  if (!m) bad(`not a size: ${value}`);
  return Math.round(Number(m[1]) * { "": 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[m[2].toLowerCase()]);
};

const args = { arms: [], pairs: 3, make: false, json: false, options: {} };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const flag = argv[i];
  const value = () => {
    if (i + 1 >= argv.length) bad(`${flag} needs a value`);
    return argv[++i];
  };
  if (flag === "--dir") args.dir = resolve(value());
  else if (flag === "--make") args.make = true;
  else if (flag === "--json") args.json = true;
  else if (flag === "--pairs") args.pairs = Number(value());
  else if (flag === "--seed") args.options.seed = Number(value());
  else if (flag === "--sessions") args.options.sessions = Number(value());
  else if (flag === "--median") args.options.median = size(value());
  else if (flag === "--compressed") args.options.compressed = Number(value());
  else if (flag === "--arm") {
    const [name, rest] = value().split(/=(.*)/s);
    if (!name || !rest) bad("--arm takes NAME=ENTRY[,threads=N]");
    const [entry, ...settings] = rest.split(",");
    const threads = settings.find((s) => s.startsWith("threads="))?.slice("threads=".length) ?? "default";
    if (threads !== "default" && !(/^\d+$/.test(threads) && Number(threads) >= 1)) bad(`--arm ${name}: threads is a whole number, 1 or more, not ${threads}`);
    if (settings.some((s) => !s.startsWith("threads="))) bad(`--arm ${name}: the only setting is threads=N`);
    if (args.arms.some((arm) => arm.name === name)) bad(`--arm ${name}: each arm needs its own name`);
    args.arms.push({ name, entry: resolve(entry), threads });
  } else if (flag === "--help" || flag === "-h") {
    process.stdout.write(`${usage()}\n`);
    process.exit(0);
  } else bad(`unknown argument: ${flag}`);
}
if (args.options.compressed !== undefined && !(args.options.compressed >= 0 && args.options.compressed <= 1)) bad("--compressed is a share from 0 to 1");
for (const [name, value] of Object.entries(args.options)) if (name !== "compressed" && (!Number.isSafeInteger(value) || value < (name === "seed" ? 0 : 1))) bad(`--${name} is a whole number, not ${value}`);
if (!Number.isSafeInteger(args.pairs) || args.pairs < 1) bad(`--pairs is a whole number, 1 or more, not ${args.pairs}`);
if (!args.dir || args.arms.length === 0) bad("--dir and at least one --arm are needed");

const home = join(args.dir, "home");
const answersFile = join(args.dir, "answers.json");
if (args.make) {
  await mkdir(args.dir, { recursive: true });
  const options = { ...DEFAULTS, ...args.options };
  const { answers, bytes } = await makeHome(home, options);
  await writeFile(answersFile, JSON.stringify(answers));
  await writeFile(join(args.dir, "made.json"), JSON.stringify({ ...options, bytes, sessions: answers.length }));
}
const made = JSON.parse(await readFile(join(args.dir, "made.json"), "utf8"));

const once = async (arm) => {
  const { stdout } = await run(process.execPath, [join(here, "one.mjs"), arm.entry, home, arm.threads, answersFile], { maxBuffer: 1 << 20 });
  return JSON.parse(stdout.trim().split("\n").pop());
};

await once(args.arms[0]); // warms the page cache; not timed
const runs = new Map(args.arms.map((arm) => [arm.name, []]));
for (let round = 0; round < args.pairs; round++) {
  const order = round % 2 === 0 ? args.arms : [...args.arms].reverse();
  for (const arm of order) runs.get(arm.name).push(await once(arm));
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
const all = [...runs.values()].flat();
const digests = new Set(all.map((r) => r.digest));
const differ = all.reduce((n, r) => n + (r.differ ?? 0), 0);
const first = args.arms[0].name;
const summary = args.arms.map(({ name, threads }) => {
  const rs = runs.get(name);
  return { arm: name, threads, runs: rs.length, wallMs: median(rs.map((r) => r.wallMs)), cpuMs: median(rs.map((r) => r.cpuMs)), peakRssMb: median(rs.map((r) => r.peakRssMb)) };
});
for (const row of summary) {
  const base = summary.find((r) => r.arm === first);
  row.vsFirst = { wall: +(row.wallMs / base.wallMs).toFixed(3), cpu: +(row.cpuMs / base.cpuMs).toFixed(3), peakRss: +(row.peakRssMb / base.peakRssMb).toFixed(3) };
}
const result = { home: { seed: made.seed, sessions: made.sessions, bytes: made.bytes }, arms: summary, sameTotals: digests.size === 1, sessionsDiffering: differ, runs: Object.fromEntries(runs) };

if (args.json) process.stdout.write(`${JSON.stringify(result)}\n`);
else {
  process.stdout.write(`home: seed ${made.seed}, ${made.sessions} sessions, ${(made.bytes / 1024 ** 2).toFixed(1)} MiB\n`);
  for (const r of summary) process.stdout.write(`${r.arm.padEnd(12)} threads ${String(r.threads).padEnd(8)} wall ${r.wallMs} ms (x${r.vsFirst.wall})  cpu ${r.cpuMs} ms (x${r.vsFirst.cpu})  peak ${r.peakRssMb} MB (x${r.vsFirst.peakRss})  [${r.runs} runs, medians]\n`);
  process.stdout.write(`totals: ${digests.size === 1 ? "the same in every run" : "DIFFER between runs"}; sessions differing from the known answers: ${differ}\n`);
}
process.exit(digests.size === 1 && differ === 0 ? 0 : 1);
