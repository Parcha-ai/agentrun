#!/usr/bin/env node
// A run's timeline from the server's log alone: every step mark (src/step-marks.ts) of each run, in the order the steps
// began, each with its start's offset from the run's create and its length.
//
//   node scripts/run-steps.mjs [log file]            a table per run (stdin when no file is named)
//   node scripts/run-steps.mjs --json [log file]     the same as JSON: { runs: [{ run, steps: [...] }] }
//   node scripts/run-steps.mjs --run <id> [...]      that run only
//
// A mark is one line `at=<end> event=step run=<id> step=<name> ms=<length> [field=value ...]`, wherever it stands in its
// line (a runner's lines carry its prefix), so a step began `ms` before `at`. Offsets are from the start of the run's
// `run.create` (its earliest step's when the log has no create), and steps are ordered by their start, then their end.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const MARK = /(?:^|\s)at=(\S+) event=step(?=\s|$)(.*)$/;
const FIELD = /([A-Za-z_][\w.]*)=("[^"]*"|\S*)/g;

/** The step marks in `text` (a log), in the order their lines stand: { run, step, ms, end (epoch ms), start, fields }. */
export function stepMarksOf(text) {
  const marks = [];
  for (const line of text.split(/\r?\n/)) {
    const found = MARK.exec(line);
    if (!found) continue;
    const end = Date.parse(found[1]);
    const fields = {};
    for (const [, key, raw] of found[2].matchAll(FIELD)) fields[key] = raw.startsWith('"') ? raw.slice(1, -1) : raw;
    const { run, step, ms: msText, ...rest } = fields;
    const ms = Number(msText);
    if (!run || !step || !Number.isFinite(end) || !Number.isFinite(ms)) continue;
    marks.push({ run, step, ms, end, start: end - ms, fields: rest });
  }
  return marks;
}

/** Each run's timeline, runs in the order their first mark stands: { run, at (its zero, ISO), steps: [{ step, offsetMs,
 *  ms, fields }] }. */
export function timelinesOf(marks) {
  const byRun = new Map();
  marks.forEach((mark, index) => {
    if (!byRun.has(mark.run)) byRun.set(mark.run, []);
    byRun.get(mark.run).push({ ...mark, index });
  });
  return [...byRun].map(([run, list]) => {
    list.sort((a, b) => a.start - b.start || a.end - b.end || a.index - b.index);
    const created = list.find((mark) => mark.step === "run.create");
    const zero = created ? created.start : list[0].start;
    return {
      run,
      at: new Date(zero).toISOString(),
      steps: list.map((mark) => ({ step: mark.step, offsetMs: mark.start - zero, ms: mark.ms, fields: mark.fields })),
    };
  });
}

/** A timeline as a table: one row a step, its start's offset, its length and its fields. */
export function tableOf(timeline) {
  const rows = timeline.steps.map((s) => [String(s.offsetMs), String(s.ms), s.step, Object.entries(s.fields).map(([k, v]) => `${k}=${v}`).join(" ")]);
  const head = ["offset_ms", "ms", "step", "fields"];
  const widths = head.map((title, at) => Math.max(title.length, ...rows.map((row) => row[at].length)));
  const line = (cells) => cells.map((cell, at) => (at < 2 ? cell.padStart(widths[at]) : at < 3 ? cell.padEnd(widths[at]) : cell)).join("  ").trimEnd();
  return [`run ${timeline.run} (from ${timeline.at})`, line(head), ...rows.map(line)].join("\n");
}

function main(argv) {
  let json = false;
  let only;
  let file;
  for (let at = 0; at < argv.length; at++) {
    const arg = argv[at];
    if (arg === "--json") json = true;
    else if (arg === "--run") only = argv[++at];
    else if (arg === "-h" || arg === "--help") {
      process.stdout.write("usage: run-steps.mjs [--json] [--run <id>] [log file]\n");
      return 0;
    } else if (file === undefined) file = arg;
    else {
      process.stderr.write(`run-steps: one log file at most, not ${arg}\n`);
      return 2;
    }
  }
  const text = readFileSync(file ?? 0, "utf8");
  const timelines = timelinesOf(stepMarksOf(text)).filter((t) => only === undefined || t.run === only);
  if (json) process.stdout.write(`${JSON.stringify({ runs: timelines }, null, 2)}\n`);
  else process.stdout.write(timelines.length === 0 ? "no step marks\n" : `${timelines.map(tableOf).join("\n\n")}\n`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
