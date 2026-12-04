// The run's record: checks (pass, fail, warn, skip), timings, created ids, cleanup. Each check prints as a TAP line as it
// happens (a warn is TAP's TODO: shown, never counted as a failure; a skip is TAP's SKIP), and the end writes
// report.json and summary.md.
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mask, stats } from "./core.mjs";

export function createReport({ out, meta, ledger, print = (line) => process.stdout.write(`${line}\n`) }) {
  const report = { meta: { ...meta, started: new Date().toISOString() }, checks: [], timings: {}, created: [], cleanup: [], notes: [] };
  let n = 0;
  print("TAP version 14");
  /** pass: true, false or null (skip). severity "warn" makes a false a warning. kind: the pane kind the check is of. */
  const check = (scenario, id, pass, detail = "", { severity = "fail", kind } = {}) => {
    const text = mask(String(detail)).replace(/\s+/g, " ").slice(0, 600);
    const name = `${kind ? `${kind}/` : ""}${scenario}/${id}`;
    report.checks.push({ kind, scenario, id, pass, severity: pass === false ? severity : undefined, detail: text, at: new Date().toISOString() });
    n++;
    if (pass === null) print(`ok ${n} - ${name} # SKIP ${text}`);
    else if (pass === false && severity === "warn") print(`not ok ${n} - ${name} # TODO warn: ${text}`);
    else print(`${pass ? "ok" : "not ok"} ${n} - ${name}${text ? ` # ${text}` : ""}`);
    return pass;
  };
  const skip = (scenario, id, why, opts) => check(scenario, id, null, why, opts);
  /** A timing sample (ms) under `name`, kept for the stats table. */
  const time = (name, ms) => { (report.timings[name] ??= []).push(typeof ms === "number" ? Math.round(ms) : ms); };
  /** A limit check that also keeps the sample. */
  const under = (scenario, id, ms, limit, extra = "", opts = {}) => {
    time(opts.metric ?? `${opts.kind ? `${opts.kind}_` : ""}${id}`, ms);
    return check(scenario, id, typeof ms === "number" && ms <= limit, `${ms ?? "none"} ms (limit ${limit})${extra ? `; ${extra}` : ""}`, opts);
  };
  const created = (kind, id, note = "") => {
    report.created.push({ kind, id, note });
    if (ledger) try { appendFileSync(ledger, `${kind} ${id} ${note} [autoqa ${meta.tag}] ${new Date().toISOString()}\n`); } catch {}
  };
  const finish = () => {
    report.meta.finished = new Date().toISOString();
    const c = report.checks;
    report.summary = { pass: c.filter((x) => x.pass === true).length, fail: c.filter((x) => x.pass === false && x.severity !== "warn").length, warn: c.filter((x) => x.pass === false && x.severity === "warn").length, skip: c.filter((x) => x.pass === null).length };
    const st = {};
    for (const [k, v] of Object.entries(report.timings)) if (Array.isArray(v)) { const s = stats(v); if (s) st[k] = s; }
    report.stats = st;
    print(`1..${n}`);
    print(`# pass ${report.summary.pass} fail ${report.summary.fail} warn ${report.summary.warn} skip ${report.summary.skip}`);
    writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 2));
    writeFileSync(join(out, "summary.md"), summaryOf(report));
    return report;
  };
  return { report, check, skip, time, under, created, finish };
}

export function summaryOf(report) {
  const { meta, summary, checks, stats: st } = report;
  const kinds = [...new Set(checks.map((c) => c.kind).filter(Boolean))];
  const perKind = kinds.map((k) => {
    const of = checks.filter((c) => c.kind === k);
    return `| ${k} | ${of.filter((c) => c.pass === true).length} | ${of.filter((c) => c.pass === false && c.severity !== "warn").length} | ${of.filter((c) => c.pass === false && c.severity === "warn").length} | ${of.filter((c) => c.pass === null).length} |`;
  });
  const secs = Math.round((Date.parse(meta.finished) - Date.parse(meta.started)) / 1000);
  return [
    `# pane autoqa ${meta.tag}`, "",
    `${meta.base} (kinds ${meta.kinds.join(", ")}), ${meta.started} to ${meta.finished} (${secs} s). ${summary.pass} pass, ${summary.fail} fail, ${summary.warn} warn, ${summary.skip} skipped.${meta.cost_usd !== undefined ? ` Model spend $${meta.cost_usd} (the runs' own cost.usd).` : ""}`, "",
    "| kind | pass | fail | warn | skip |", "|---|---|---|---|---|", ...perKind, "",
    "## Failures and warnings", "",
    ...checks.filter((x) => x.pass === false).map((x) => `- ${x.severity === "warn" ? "WARN" : "FAIL"} ${x.kind ? `${x.kind}/` : ""}${x.scenario}/${x.id}: ${x.detail}`), "",
    "## Skipped", "",
    ...checks.filter((x) => x.pass === null).map((x) => `- ${x.kind ? `${x.kind}/` : ""}${x.scenario}/${x.id}: ${x.detail}`), "",
    "## Timings (ms)", "", "| metric | n | p50 | p90 | min | max |", "|---|---|---|---|---|---|",
    ...Object.entries(st).map(([k, v]) => `| ${k} | ${v.n} | ${v.p50} | ${v.p90} | ${v.min} | ${v.max} |`), "",
    "## Cleanup", "", ...report.cleanup.map((x) => `- ${mask(JSON.stringify(x))}`), "",
    ...report.notes.map((n) => `Note: ${n}`), "",
  ].join("\n");
}
