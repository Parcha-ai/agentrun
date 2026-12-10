#!/usr/bin/env node
// Pane autoqa: one harness for every pane kind (codex, pi, claude, agy). For each kind in --kinds it makes an agent,
// starts its pane on the server at --base, and runs the scenarios (lib/scenarios.mjs) through the kind's driver
// (kinds/*.mjs), then the real CLI in tmux (lib/tui.mjs), then cleans up what it made (lib/cleanup.mjs): runs cancelled
// first, agents archived and deleted, MCP servers deleted, and the runs' Archil sandboxes found (either naming,
// archil.mjs), checked for being left behind by the server, and deleted when a key is given. Prints TAP; writes OUT/report.json, OUT/summary.md, OUT/screens.
// Exit 1 on any failed check. See README.md.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { KINDS } from "./kinds/index.mjs";
import { cleanUp, cleanupChecks, sandboxCheck } from "./lib/cleanup.mjs";
import { client, loadToken, mask, now } from "./lib/core.mjs";
import { createReport } from "./lib/report.mjs";
import { LIMITS, PLAN, SCENARIOS, searchUnjudged } from "./lib/scenarios.mjs";
import { parkScenario, tuiKit, tuiScenario } from "./lib/tui.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const { values: o } = parseArgs({ options: {
  base: { type: "string" }, "token-file": { type: "string" }, "token-var": { type: "string", default: "AGENTRUN_TOKEN" }, "token-env": { type: "string" },
  kinds: { type: "string", default: "codex,pi,claude,agy" }, only: { type: "string" }, skip: { type: "string" }, reps: { type: "string", default: "3" },
  out: { type: "string" }, tag: { type: "string" }, ledger: { type: "string" }, repo: { type: "string", default: "octocat/Spoon-Knife" },
  computers: { type: "string", default: '[{"kind":"sandbox","provider":"e2b"}]' }, "max-cost-usd": { type: "string", default: "2" },
  "codex-model": { type: "string", default: "openrouter/openai/gpt-6.1-terra" }, "pi-model": { type: "string" }, "claude-model": { type: "string" }, "agy-model": { type: "string" },
  "mcp-url": { type: "string" }, "mcp-name": { type: "string", default: "qamcp" }, "expect-web-search": { type: "boolean" },
  "park-run": { type: "string", multiple: true }, "no-tui": { type: "boolean" }, cli: { type: "string" }, node: { type: "string", default: process.execPath }, "tmux-prefix": { type: "string", default: "autoqa-" },
  keep: { type: "boolean" }, limits: { type: "string" }, record: { type: "boolean" },
  "archil-exec": { type: "string" }, "archil-key-env": { type: "string" }, "archil-scheme": { type: "string", default: "both" }, "archil-server": { type: "string" },
  janitor: { type: "string", default: "auto" }, "janitor-wait-s": { type: "string", default: "60" }, "idle-wait-s": { type: "string" }, help: { type: "boolean", short: "h" },
} });
if (o.help || !o.base) {
  console.log("usage: autoqa.mjs --base URL (--token-env VAR | --token-file FILE [--token-var NAME]) [--kinds codex,pi,claude,agy] [--reps 3] [--only s1,s2] [--skip s] [--cli PATH] [--no-tui] [--archil-exec CMD | --archil-key-env VAR] [--archil-server LABEL] ... (README.md)");
  process.exit(o.help ? 0 : 2);
}
const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(4, 13).toLowerCase();
const tag = o.tag ?? `aq${stamp.replace("t", "")}${Math.random().toString(36).slice(2, 5)}`;
const OUT = o.out ?? join(process.env.AUTOQA_OUT ?? join(tmpdir(), "pane-autoqa"), tag);
mkdirSync(join(OUT, "screens"), { recursive: true });
if (o.record) mkdirSync(join(OUT, "transcripts"), { recursive: true });
const ledger = o.ledger ?? join(OUT, "created.txt");
const T = { ...LIMITS, ...(o.limits ? JSON.parse(o.limits) : {}) };
const kinds = o.kinds.split(",").map((k) => k.trim()).filter(Boolean);
for (const k of kinds) if (!KINDS[k]) { console.error(`unknown kind ${k}: ${Object.keys(KINDS).join(", ")}`); process.exit(2); }
const token = loadToken({ tokenFile: o["token-file"], tokenVar: o["token-var"], tokenEnv: o["token-env"] });
const c = client({ base: o.base, token });
const R = createReport({ out: OUT, ledger, meta: { tag, base: o.base, kinds, reps: Number(o.reps), argv: process.argv.slice(2).map(mask) } });
const want = (s) => (!o.only || o.only.split(",").includes(s)) && !(o.skip ?? "").split(",").includes(s);
const kit = tuiKit({ ...o, cli: o.cli ?? "" }, OUT, tag);
const runDir = mkdtempSync(join(tmpdir(), "pane-autoqa-cwd-"));
const save = (name, text) => { if (text) writeFileSync(join(OUT, "screens", `${name}.txt`), mask(text)); };

// ---------------------------------------------------------------- health
{
  const h = await c.api("GET", "/health");
  R.check("health", "server_answers", h.status === 200 || h.status === 404, `GET /health ${h.status} ${JSON.stringify(h.json).slice(0, 120)}`);
  const w = await c.api("GET", "/agents?limit=1");
  R.check("health", "token_accepted", w.status === 200, `GET /agents ${w.status}`);
  if (w.status !== 200) { R.finish(); process.exit(1); }
}

// ---------------------------------------------------------------- kinds
const perKind = {};
const shared = {};
for (const name of kinds) {
  const k = KINDS[name];
  const avail = k.available ? await k.available() : true;
  const S = (perKind[name] = {});
  const x = { c, o, R, k, T, S, tag, reps: Number(o.reps), save, shared, sandboxes: async ({ runs }) => (archilKey() ? archil(idsArgs([], runs)) : undefined) };
  if (avail !== true) { R.skip("kind", "driver_available", avail, { kind: name }); continue; }
  if (o.record) x.log = (frame) => writeFileSync(join(OUT, "transcripts", `${name}.jsonl`), `${JSON.stringify(frame)}\n`, { flag: "a" });
  const t0 = now();
  for (const sc of PLAN) {
    if (!want(sc)) continue;
    if (S.unsupported) { R.skip("kind", "scenarios", `${PLAN.slice(PLAN.indexOf(sc)).filter(want).join(", ")} not run: ${S.unsupported}`, { kind: name }); break; }
    process.stdout.write(`# == ${name} ${sc}\n`);
    try { await SCENARIOS[sc](x); } catch (e) { R.check(sc, "scenario_crashed", false, e?.stack ?? String(e), { kind: name }); }
  }
  searchUnjudged(x);
  if (want("tui") && !S.unsupported) {
    process.stdout.write(`# == ${name} tui\n`);
    if (!o.cli) R.skip("tui", "cli", "no --cli: the TUI walk needs the CLI under test", { kind: name });
    else try { await tuiScenario(x, kit, runDir); } catch (e) { R.check("tui", "scenario_crashed", false, e?.stack ?? String(e), { kind: name }); }
  }
  for (const p of o["park-run"] ?? []) {
    const [pk, run] = p.split(":");
    if (pk === name && o.cli) try { await parkScenario(x, kit, runDir, run); } catch (e) { R.check("park", "scenario_crashed", false, e?.stack ?? String(e), { kind: name }); }
  }
  R.time(`${name}_scenarios_s`, Math.round((now() - t0) / 1000));
  S.session?.close?.();
}

// ---------------------------------------------------------------- cleanup
// Every pane run is cancelled first (an agent's DELETE is refused while any of its runs is live, and the cancel is what
// releases a provider sandbox), the cost read while the runs exist, then the agents and MCP servers deleted
// (lib/cleanup.mjs). The server's own cleanup is judged from the cancels: --janitor-wait-s after the last was answered.
async function cleanup() {
  kit.killAll();
  if (o.keep) { R.report.cleanup.push({ kept: true }); return; }
  const done = await cleanUp({
    api: c.api,
    created: R.report.created,
    record: (kind, id, note) => R.created(kind, id, note),
    note: (row) => R.report.cleanup.push(row),
    afterCancel: async () => {
      // The model spend, read from each run before its agent (and so the run) is deleted.
      let usd = 0;
      for (const r of R.report.created.filter((y) => y.kind === "run")) {
        const cost = (await c.api("GET", `/runs/${r.id}`)).json?.cost;
        if (typeof cost?.usd === "number") { usd += cost.usd; R.time(`cost_usd_${String(r.note).match(/kind=(\w+)/)?.[1] ?? "run"}`, Math.round(cost.usd * 10000) / 10000); }
      }
      R.report.meta.cost_usd = Math.round(usd * 10000) / 10000;
    },
  });
  // What could not be removed is a failed check each: the run exits 1 with resources left.
  cleanupChecks(R, done);
  const since = Math.max(0, ...done.cancelled.map((y) => y.at));
  await archilSweep(R.report.created.filter((y) => y.kind === "agent").map((y) => y.id), done.cancelled.map((y) => y.run), since);
}

/** archil.mjs over the runs and agents given: its events. Through --archil-exec, or with the key from --archil-key-env. */
function archil(args) {
  const script = join(here, "archil.mjs");
  const base = ["--scheme", o["archil-scheme"], ...(o["archil-server"] ? ["--server", o["archil-server"]] : []), ...args];
  const r = o["archil-exec"]
    ? spawnSync(o["archil-exec"], [o.node, script, ...base], { encoding: "utf8", timeout: 240_000 })
    : spawnSync(o.node, [script, ...base], { encoding: "utf8", timeout: 240_000, env: { PATH: process.env.PATH, HOME: process.env.HOME, ARCHIL_API_KEY: process.env[o["archil-key-env"]] ?? "", ...(process.env.AUTOQA_ARCHIL_SDK ? { AUTOQA_ARCHIL_SDK: process.env.AUTOQA_ARCHIL_SDK } : {}) } });
  const events = String(r.stdout ?? "").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return { event: "unparsed", line: mask(l).slice(0, 200) }; } });
  return { status: r.status, error: r.error?.message ?? (r.status ? mask(String(r.stderr ?? "")).slice(-300) : undefined), events };
}
// Declared as functions: the scenarios (x.sandboxes) call them before this part of the module is reached.
function archilKey() { return Boolean(o["archil-exec"] || (o["archil-key-env"] && process.env[o["archil-key-env"]])); }
function idsArgs(agents, runs) { return ["--agents", agents.join(","), "--runs", runs.join(",")]; }

/** The runs' and agents' Archil sandboxes: left behind by the server after the cancels (FAIL where the provider's
 *  janitor should have released them, WARN on an earlier pane server, which never deletes them), then deleted here when
 *  there is a key. Without one, report.json says what to look for. */
async function archilSweep(agents, runs, since) {
  const sc = "archil";
  if (!agents.length && !runs.length) return R.skip(sc, "sweep", "nothing made");
  if (!archilKey()) {
    const selectors = [
      ...(o["archil-scheme"] !== "provider" ? agents.map((a) => ({ scheme: "pane", labels: { "agentrun.agent": a, ...(o["archil-server"] ? { "agentrun.server": o["archil-server"] } : {}) } })) : []),
      ...(o["archil-scheme"] !== "pane" ? runs.map((r) => ({ scheme: "provider", name: "computer-*", packed: { "agentrun.run": r } })) : []),
    ];
    R.report.archil_unchecked = { agents, runs, selectors, sweep: "node archil.mjs --scheme both --server LABEL --agents A,.. --runs R,.. --delete (ARCHIL_API_KEY in its env)" };
    R.check(sc, "sweep", false, `skipped: no Archil key (${o["archil-key-env"] ? `${o["archil-key-env"]} is empty` : "no --archil-key-env"}); the sandboxes of ${agents.length} agents and ${runs.length} runs were neither checked nor removed: report.json archil_unchecked lists them by label`, { severity: "warn" });
    R.report.notes.push(`Archil sandboxes were not checked (no key). To clear them: ${R.report.archil_unchecked.sweep}, with the agents and runs in report.json archil_unchecked.`);
    return;
  }
  const ids = idsArgs(agents, runs);
  const waitS = Number(o["janitor-wait-s"]);
  const look = await sandboxCheck({ list: async () => archil(ids), since: since || now(), waitMs: waitS * 1000, janitor: o.janitor });
  if (look.status !== 0 || look.errors.length) R.check(sc, "list_ran", false, `exit ${look.status} ${look.error ?? ""} ${JSON.stringify(look.errors[0] ?? "").slice(0, 200)}`);
  R.report.archil = { scheme_detected: look.detected, janitor: o.janitor, wait_s: waitS, waited_s: Math.round(look.waitedMs / 1000) };
  const { left } = look;
  R.check(sc, "server_cleaned_up", left.length === 0, left.length ? `${left.length} sandbox(es) left ${Math.round(look.waitedMs / 1000)} s after the last cancel was answered: ${left.map((e) => `${e.id} (${e.scheme}, ${e.run ?? e.agent}, ${e.status})`).join("; ")}${look.severity === "warn" ? " (an earlier pane server never deletes them)" : ""}` : `none of ${runs.length} runs' sandboxes left`, { severity: look.severity });
  if (!left.length) return;
  const sweep = archil([...ids, "--delete", "--ledger", ledger]);
  for (const e of sweep.events) if (e.event !== "listed") R.report.cleanup.push({ archil: e.event, ...(e.id ? { id: e.id } : {}), ...(e.scheme ? { scheme: e.scheme } : {}), ...(e.remaining ? { remaining: e.remaining } : {}), ...(e.error ? { error: mask(e.error).slice(0, 200) } : {}) });
  for (const e of sweep.events.filter((y) => y.event === "listed")) R.report.created.push({ kind: "archil_sandbox", id: e.id, note: `${e.scheme} agent=${e.agent ?? "-"} run=${e.run ?? "-"}` });
  const remaining = sweep.events.filter((e) => e.event === "relisted").flatMap((e) => e.remaining);
  const errs = sweep.events.filter((e) => e.event === "error");
  R.check(sc, "sweep_deleted", sweep.status === 0 && errs.length === 0 && remaining.length === 0, `${sweep.events.filter((e) => e.event === "deleted").length} deleted, ${errs.length} errors, remaining ${JSON.stringify(remaining)}`);
}

try { await cleanup(); } catch (e) { R.check("cleanup", "crashed", false, `cleanup threw, what it made may be left: ${mask(String(e?.stack ?? e)).slice(0, 400)}`); }
const report = R.finish();
console.log(`# ${join(OUT, "summary.md")}`);
process.exit(report.summary.fail ? 1 : 0);
