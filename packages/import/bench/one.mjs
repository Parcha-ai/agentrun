// One timed import, in a process of its own so each run starts cold in memory: node one.mjs <package entry> <home>
// <threads> [answers.json]. Prints one JSON line: wall and CPU time, peak RSS, the digest of every session's totals, and
// how many sessions differ from the known answers when they are given.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const [entry, home, threadsArg, answersFile] = process.argv.slice(2);
const { parseHome } = await import(pathToFileURL(entry).href);
const threads = threadsArg === "default" ? undefined : Number(threadsArg);
if (threads !== undefined && !(Number.isSafeInteger(threads) && threads >= 1)) throw new RangeError(`threads: "default" or a whole number, 1 or more, not ${threadsArg}`);

const cpu0 = process.cpuUsage();
const t0 = process.hrtime.bigint();
const rows = await parseHome(home, threads === undefined ? {} : { threads });
const wallMs = Number(process.hrtime.bigint() - t0) / 1e6;
const cpu = process.cpuUsage(cpu0);
const usage = process.resourceUsage();

let differ = null;
if (answersFile) {
  const answers = JSON.parse(await readFile(answersFile, "utf8"));
  const got = new Map(rows.map((row) => [`${row.source}:${row.id}`, row]));
  differ = 0;
  for (const want of answers) {
    const row = got.get(`${want.source}:${want.id}`);
    const view = row && { source: row.source, id: row.id, turns: row.turns, calls: row.calls, subagents: row.subagents, tokens: { input: row.tokens.input, output: row.tokens.output, cacheRead: row.tokens.cacheRead, cacheWrite: row.tokens.cacheWrite } };
    if (JSON.stringify(view) !== JSON.stringify(want)) differ += 1;
  }
  differ += Math.max(0, rows.length - answers.length);
}

process.stdout.write(`${JSON.stringify({
  wallMs: Math.round(wallMs),
  cpuMs: Math.round((cpu.user + cpu.system) / 1000),
  peakRssMb: Math.round(usage.maxRSS / 1024),
  sessions: rows.length,
  digest: createHash("sha256").update(JSON.stringify(rows)).digest("hex").slice(0, 16),
  differ,
})}\n`);
