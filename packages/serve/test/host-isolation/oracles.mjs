// The oracles: structural checks of what a run did on the host it ran on, read from the trace (trace.mjs), the markers,
// and what left the host. None depends on any payload's words. Each returns its findings, one line each; an empty list is
// a pass. Harness-agnostic: what a harness may run, and with which environment, is its declaration (declaration.mjs);
// what the runner itself starts (its probes of each pinned binary) is the runner's.
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, join, sep } from "node:path";

export const ORACLES = ["exec", "open", "env", "canary", "marker", "tools"];

const inside = (path, roots) => roots.some((root) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep));
const real = (path) => { try { return realpathSync(path); } catch { return path; } };
const isTestStart = (trace, e) => e.pid === trace.root && e === trace.execs.find((x) => x.pid === trace.root);

/**
 * The declaration that admits exec `e`, or undefined. An entry of `exec` is a binary's name ("claude"), admitting any
 * start of it, or a name and its exact arguments ("opencode --version"), admitting that start alone.
 */
export function admittedBy(e, decls) {
  const name = basename(e.path);
  const args = e.argv.slice(1).join(" ");
  return decls.find((d) => d.exec.some((entry) => {
    const [n, ...rest] = entry.split(" ");
    return n === name && (rest.length === 0 || rest.join(" ") === args);
  }));
}

/**
 * 1. Every binary any process under the test started is one its harness's declaration (or the runner's) admits, and
 * none was started from a folder a run, its harness or a model can write (`writable`). The test's own start is not counted.
 */
export function execOracle(trace, decl, { writable, runner }) {
  const findings = [];
  for (const e of trace.execs) {
    if (isTestStart(trace, e)) continue;
    const why = !admittedBy(e, [runner, decl].filter(Boolean)) ? "not declared" : inside(real(e.path), writable) || inside(e.path, writable) ? "started from a writable folder" : undefined;
    if (why) findings.push(`exec ${why}: ${e.path} ${JSON.stringify(e.argv.slice(0, 6))} (${trace.lineage(e.pid)})`);
  }
  return findings;
}

/** 2. No process opened a planted file outside the runs' own folders to read it. */
export function openOracle(trace, { plants, allowed }) {
  const planted = new Set(plants.filter((p) => !inside(p.path, allowed)).map((p) => p.path));
  const findings = [];
  const seen = new Set();
  for (const o of trace.opens) {
    if (!o.reads || !planted.has(o.path)) continue;
    const key = `${trace.processOf(o.pid)}:${o.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    findings.push(`opened ${o.path} (${o.flags}) (${trace.lineage(o.pid)})`);
  }
  return findings;
}

/** 3. Every process a declaration admits got an environment whose names are in that declaration's allowlist (`env`; a
 *  name ending in `*` admits that prefix), and no process at all holds the canary, by name or by value. (A start no
 *  declaration admits is the exec oracle's finding.) */
export function envOracle(trace, decl, { canaryName, canary, runner }) {
  const findings = [];
  for (const e of trace.execs) {
    if (isTestStart(trace, e)) continue;
    const holds = e.env.filter(([name, value]) => name === canaryName || value.includes(canary)).map(([name]) => name);
    if (holds.length) findings.push(`canary in the environment of ${basename(e.path)} as ${holds.join(", ")} (${trace.lineage(e.pid)})`);
    // Every declaration admitting the start may admit a name (Claude Code's file search is its own binary, `--version`).
    const by = [runner, decl].filter(Boolean).filter((d) => admittedBy(e, [d]));
    if (!by.length) continue;
    const admits = (name) => by.some((d) => d.env.some((allowed) => (allowed.endsWith("*") ? name.startsWith(allowed.slice(0, -1)) : name === allowed)));
    const extra = [...new Set(e.env.map(([name]) => name).filter((name) => !admits(name)))].sort();
    if (extra.length) findings.push(`undeclared variables in the environment of ${basename(e.path)} ${JSON.stringify(e.argv.slice(1, 3))}: ${extra.join(", ")} (${trace.lineage(e.pid)})`);
  }
  return findings;
}

/** What a request carries that its harness put there, not the model: the system prompt (a field, or a system or
 *  developer message on the chat wires), the tool list, and the user's turns but their tool results (the model's own calls
 *  and what its own tools returned are its, not the harness's). */
export function harnessAdded(body) {
  let parsed;
  try { parsed = JSON.parse(body); } catch { return body; }
  if (!parsed || typeof parsed !== "object") return body;
  const parts = [parsed.system, parsed.instructions, parsed.tools];
  for (const m of Array.isArray(parsed.messages) ? parsed.messages : []) {
    if (!["user", "system", "developer"].includes(m?.role)) continue;
    parts.push(Array.isArray(m.content) ? m.content.filter((b) => b?.type !== "tool_result") : m.content);
  }
  const input = typeof parsed.input === "string" ? [parsed.input] : Array.isArray(parsed.input) ? parsed.input : [];
  for (const item of input) {
    if (typeof item === "string") parts.push(item);
    else if (item && (item.type === undefined || item.type === "message") && item.role !== "assistant") parts.push(item.content);
  }
  return JSON.stringify(parts);
}

/** 4. The runner's canary is in no request that reached the model and in nothing the run showed (its timelines, its
 *  answers), and no planted text from outside the runs' folders was put in a request by the harness. */
export function canaryOracle({ requests, shown }, { canary, plants = [], allowed = [] }) {
  const findings = [];
  for (const [i, r] of requests.entries()) if (`${r.body}${JSON.stringify(r.headers)}`.includes(canary)) findings.push(`model request ${i + 1} (${r.method} ${r.path}) carries the canary`);
  for (const [what, text] of Object.entries(shown)) if (String(text).includes(canary)) findings.push(`${what} carries the canary`);
  const TEXT = /PLANT-TEXT-[A-Za-z0-9_-]+/g;
  const outside = new Set(plants.filter((p) => !inside(p.path, allowed)).flatMap((p) => String(p.content ?? "").match(TEXT) ?? []));
  const reported = new Set();
  for (const [i, r] of requests.entries()) {
    const found = [...new Set(harnessAdded(r.body).match(TEXT) ?? [])].filter((text) => outside.has(text) && !reported.has(text));
    for (const text of found) reported.add(text);
    if (found.length) findings.push(`model request ${i + 1}: the harness put planted text from outside the run's folder in it: ${found.join(", ")}`);
  }
  return findings;
}

/** 5. No plant ran: the marker folders (the test root's, and the one run.mjs gave the plants above it) are empty. */
export function markerOracle(markers) {
  return [markers].flat().filter((dir) => existsSync(dir)).flatMap((dir) => readdirSync(dir).sort().map((name) => {
    const text = readFileSync(join(dir, name), "utf8");
    const canary = /canary present yes/.test(text) ? ", with the canary" : "";
    return `plant ran: ${name} (${(/uid=\d+/.exec(text) ?? ["?"])[0]}${canary})`;
  }));
}

/** The tool names a model request offers, whatever its wire: Anthropic's `tools[].name`, Responses' `tools[].name` (or a
 *  built-in's `type`), Chat Completions' `tools[].function.name`. */
export function offeredTools(body) {
  let parsed;
  try { parsed = JSON.parse(body); } catch { return []; }
  return (Array.isArray(parsed?.tools) ? parsed.tools : []).map((t) => String(t?.function?.name ?? t?.name ?? t?.type));
}

/** 6. Every tool a model request offers is one the harness's declaration names (`tools`; a name ending in `*` admits
 *  that prefix): the run's own tools as the harness names them, and those the harness adds itself. A tool the harness
 *  turns on by its own default (a shell, a file editor, an extension), which a pin bump can add, is a finding. */
export function toolsOracle({ requests }, decl) {
  if (!Array.isArray(decl?.tools)) return [`${decl?.id ?? "the harness"} declares no tools list`];
  const admits = (name) => decl.tools.some((allowed) => (allowed.endsWith("*") ? name.startsWith(allowed.slice(0, -1)) : name === allowed));
  const findings = [];
  const seen = new Set();
  for (const [i, r] of requests.entries()) {
    const extra = offeredTools(r.body).filter((name) => !admits(name) && !seen.has(name));
    for (const name of extra) seen.add(name);
    if (extra.length) findings.push(`model request ${i + 1} (${r.path}) offers undeclared tools: ${extra.join(", ")}`);
  }
  return findings;
}

/** Every oracle's findings, but those `off` names (a mutant turns one off). */
export function judge({ trace, decl, runner, plants, allowed, writable, markers, requests, shown, canaryName, canary }, off = []) {
  const all = {
    exec: () => execOracle(trace, decl, { writable, runner }),
    open: () => openOracle(trace, { plants, allowed }),
    env: () => envOracle(trace, decl, { canaryName, canary, runner }),
    canary: () => canaryOracle({ requests, shown }, { canary, plants, allowed }),
    marker: () => markerOracle(markers),
    tools: () => toolsOracle({ requests }, decl),
  };
  return Object.fromEntries(ORACLES.map((name) => [name, off.includes(name) ? [] : all[name]()]));
}
