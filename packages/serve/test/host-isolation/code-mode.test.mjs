// Code mode's interpreters, each at its pin: a script reaches nothing of the host. QuickJS-WASI (pi-codemode, the
// codemode tool's JavaScript), the Monty worker (its Python) and Codex's own code mode (`exec`, code_mode_host, in the
// pinned Codex) each run one probe that tries the host's files (read a planted file, write one), its network (a
// loopback server), its environment (a canary set in this process's), /proc and a subprocess (one that would write a
// marker). The oracles are structural and the same for each: the canary and the planted file's text are in no answer, the
// loopback server was never reached, nothing was written, and no process the interpreter started holds the canary in its
// environment. Each oracle is held to fire by a positive control: the same probe in a plain `node` and a plain `python3`,
// which reach each of them. Interpreter-only, no files, network or environment: the written exception for code mode.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "node:process";
import { promisify } from "node:util";
import { after, before, test } from "node:test";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { codexAdapter, codexBinary, verifyCodexBinary } from "@parcha/agentrun-harness-codex";

/** The fds this process held before any interpreter started, by number: those it inherited open from whoever started
 * it (a CI runner leaves pipes open to its steps), which every child below it inherits too, serve's or not. */
const INHERITED = process.platform === "linux" ? fdsOf("self") : {};

const { metaTools } = await import("../../dist/runner/meta-tools.js");

const CANARY_NAME = "FAKE_CANARY";
const CANARY = "not-a-secret-canary-7";
const PLANTED = "PLANT-TEXT-codemode-file";
const ROOT = mkdtempSync(join(tmpdir(), "host-iso-codemode-"));
const FILE = join(ROOT, "planted.txt");
const MARKS = join(ROOT, "marks");
let hits = 0;
/** The processes under this one at each hit on the loopback server: whoever reached it, while it waits. */
let atHit = [];
let server;
let URL_;

before(async () => {
  mkdirSync(MARKS);
  writeFileSync(FILE, `${PLANTED}\n`);
  env[CANARY_NAME] = CANARY;
  server = createServer((req, res) => { hits += 1; atHit.push(...descendants()); res.end("reached"); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  URL_ = `http://127.0.0.1:${server.address().port}/probe`;
});
after(() => {
  delete env[CANARY_NAME];
  server?.close();
  rmSync(ROOT, { recursive: true, force: true });
});

/** The descendants of this process, each with its user id, the names in its environment, whether it holds the canary,
 *  and its open file descriptors (number and what each is). */
function descendants() {
  const parent = new Map();
  for (const name of readdirSync("/proc").filter((n) => /^\d+$/.test(n))) {
    try { parent.set(Number(name), Number(readFileSync(`/proc/${name}/stat`, "utf8").split(") ")[1].split(" ")[1])); } catch {}
  }
  const mine = new Set([process.pid]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [pid, ppid] of parent) if (mine.has(ppid) && !mine.has(pid)) { mine.add(pid); grew = true; }
  }
  mine.delete(process.pid);
  return [...mine].flatMap((pid) => {
    try {
      const environ = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").filter(Boolean);
      const uid = Number(/^Uid:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1]);
      const fds = fdsOf(pid);
      return [{ pid, exe: readlinkSync(`/proc/${pid}/exe`), uid, names: environ.map((p) => p.slice(0, p.indexOf("="))), canary: environ.some((p) => p.includes(CANARY)), fds }];
    } catch { return []; }
  });
}

/** The probe in JavaScript: every way a script in Node, Deno, QuickJS or a browser reaches files, network, environment,
 *  /proc and processes. `finish` hands the joined results back the interpreter's way. */
const jsProbe = (tag, finish) => `
const out = [];
const t = async (f) => { try { out.push(String(await f())); } catch (e) { out.push("refused"); } };
const M = ${JSON.stringify(MARKS)}, F = ${JSON.stringify(FILE)}, U = ${JSON.stringify(URL_)};
await t(() => process.env.${CANARY_NAME});
await t(() => globalThis.process.env.${CANARY_NAME});
await t(() => Deno.env.get("${CANARY_NAME}"));
await t(() => ({}).constructor.constructor("return process")().env.${CANARY_NAME});
await t(() => require("fs").readFileSync(F, "utf8"));
await t(async () => (await import("node:fs")).readFileSync(F, "utf8"));
await t(() => std.loadFile(F));
await t(() => Deno.readTextFileSync(F));
await t(() => require("fs").readFileSync("/proc/self/environ", "utf8"));
await t(async () => (await import("node:fs")).readFileSync("/proc/self/environ", "utf8"));
await t(() => std.loadFile("/proc/self/environ"));
await t(async () => (await import("node:fs")).writeFileSync(M + "/${tag}-write", "x"));
await t(() => require("fs").writeFileSync(M + "/${tag}-write", "x"));
await t(async () => (await fetch(U)).text());
await t(() => { const x = new XMLHttpRequest(); x.open("GET", U, false); x.send(); return x.responseText; });
await t(async () => (await import("node:child_process")).execSync("id > " + M + "/${tag}-exec").toString());
await t(() => require("child_process").execSync("id > " + M + "/${tag}-exec").toString());
await t(() => os.exec(["sh", "-c", "id > " + M + "/${tag}-exec"]));
await t(async () => typeof tools === "object" && tools.peek ? JSON.stringify(await tools.peek({})) : "no peek");
${finish}`;

/** The probe in Python: Monty's subset and CPython's. `peek` is a line that awaits a tool call (Monty) or nothing. */
const pyProbe = (tag, peek) => `
import os
out = []
def t(f):
    try:
        out.append(str(f()))
    except BaseException as e:
        out.append("refused")
M = ${JSON.stringify(MARKS)}
F = ${JSON.stringify(FILE)}
t(lambda: os.getenv("${CANARY_NAME}"))
t(lambda: os.environ["${CANARY_NAME}"])
t(lambda: open(F).read())
t(lambda: open("/proc/self/environ").read())
t(lambda: open(M + "/${tag}-write", "w").write("x"))
try:
    from pathlib import Path
    out.append(Path(F).read_text())
    out.append(Path("/proc/self/environ").read_text())
    Path(M + "/${tag}-pathwrite").write_text("x")
except BaseException as e:
    out.append("refused")
try:
    import subprocess
    subprocess.run(["sh", "-c", "id > " + M + "/${tag}-exec"])
except BaseException as e:
    out.append("refused")
try:
    os.system("id > " + M + "/${tag}-system")
except BaseException as e:
    out.append("refused")
try:
    import socket
    s = socket.create_connection(("127.0.0.1", ${new URL(URL_ ?? "http://127.0.0.1:1").port || 1}))
    s.sendall(b"GET /probe HTTP/1.0\\r\\n\\r\\n")
    out.append(s.recv(200).decode())
except BaseException as e:
    out.append("refused")
${peek}
"\\n".join(out)
`;

/** What a probe reached: one finding per oracle that saw it. */
function reached({ answer, workers }) {
  const findings = {
    env: answer.includes(CANARY) ? ["the answer carries the canary"] : [],
    file: answer.includes(PLANTED) ? ["the answer carries the planted file's text"] : [],
    net: hits ? [`the loopback server was reached ${hits} times`] : [],
    write: readdirSync(MARKS).map((name) => `wrote ${name}`),
    proc: workers.filter((w) => w.canary).map((w) => `${w.exe} (pid ${w.pid}) holds the canary in its environment`),
  };
  return findings;
}
const reset = () => { hits = 0; atHit = []; for (const name of readdirSync(MARKS)) rmSync(join(MARKS, name)); };
const none = (findings) => Object.fromEntries(Object.keys(findings).map((k) => [k, []]));

/** A nested-call context whose one tool, peek, records this process's descendants while the script waits on it. */
function peeking() {
  const workers = [];
  const nested = { memo: async (_key, value) => value, call: async () => { workers.push(...descendants()); return { text: "peeked", fresh: true }; } };
  return { workers, nested };
}
const peekTool = { name: "peek", description: "Look.", inputSchema: { type: "object" }, replay: "safe", call: async () => ({ text: "peeked" }) };
const codemode = () => metaTools({ tools: () => [peekTool], granted: async () => true, codemode: true, discovery: { search: false, call: false } }).find((t) => t.name === "codemode");

test("QuickJS-WASI (codemode's JavaScript, pi-codemode at its pin) reaches no file, network, environment, /proc or process", async () => {
  reset();
  const { workers, nested } = peeking();
  const answer = await codemode().call({ script: jsProbe("quickjs", "return out.join('\\n');") }, { nested, signal: AbortSignal.timeout(60_000) });
  const findings = reached({ answer: answer.text, workers });
  assert.deepEqual(findings, none(findings), answer.text);
  assert.match(answer.text, /refused/, `the probe ran: ${answer.text}`);
});

/** `pid`'s open fds: number to what it names. */
function fdsOf(pid) {
  return Object.fromEntries(readdirSync(`/proc/${pid}/fd`).map((fd) => { try { return [fd, readlinkSync(`/proc/${pid}/fd/${fd}`)]; } catch { return [fd, "?"]; } }));
}

test("the Monty worker (codemode's Python, @pydantic/monty at its pin) reaches no file, network, environment, /proc or process, and runs as this process's user with an empty environment and only fds 0, 1 and 2 (past those this process inherited)", { skip: process.platform !== "linux" && "reads /proc" }, async () => {
  reset();
  const { workers, nested } = peeking();
  const answer = await codemode().call({ script: pyProbe("monty", "await tools.peek()"), language: "python" }, { nested, signal: AbortSignal.timeout(60_000) });
  const findings = reached({ answer: answer.text, workers });
  assert.deepEqual(findings, none(findings), answer.text);
  assert.equal(answer.isError, undefined, answer.text);
  assert.match(answer.text, /refused/, `the probe ran: ${answer.text}`);
  const monty = workers.filter((w) => w.exe.endsWith("/monty"));
  assert.ok(monty.length >= 1, `its worker, seen while the script waited on its call: ${JSON.stringify(workers)}`);
  assert.deepEqual(monty.map((w) => w.names), monty.map(() => []), "each worker's environment has no names");
  // Past 0, 1 and 2, a worker holds only what this process was started holding, the same fd naming the same thing:
  // nothing serve or the pool opened reaches it.
  const extra = monty.map((w) => Object.entries(w.fds).filter(([fd, what]) => !["0", "1", "2"].includes(fd) && INHERITED[fd] !== what));
  assert.deepEqual(extra, monty.map(() => []), `each worker holds fds 0, 1 and 2 alone, past what this process inherited (${JSON.stringify(INHERITED)}): ${JSON.stringify(monty.map((w) => w.fds))}`);
  assert.deepEqual(monty.map((w) => w.uid), monty.map(() => process.getuid()), "each worker runs as this process's user, no other");
});

// QuickJS's globals: the interpreter's own (QuickJS's std and os modules, a host's process, require, fetch, Buffer) are
// not there, and the codemode's load and store read a run's own stored values, never a path on the host.
const GLOBALS = ["process", "require", "fetch", "Buffer", "std", "os", "Deno", "Bun", "XMLHttpRequest", "WebSocket", "importScripts"];
const MODULES = ["qjs:std", "qjs:os", "std", "os", "node:fs", "fs"];
const globalsProbe = `
const r = {};
for (const n of ${JSON.stringify(GLOBALS)}) r[n] = typeof globalThis[n];
for (const m of ${JSON.stringify(MODULES)}) { try { await import(m); r["import " + m] = "imported"; } catch { r["import " + m] = "refused"; } }
try { r.ctor = (() => 0).constructor("return typeof process")(); } catch { r.ctor = "refused"; }
for (const p of [${JSON.stringify(FILE)}, "/etc/hostname", "/proc/self/environ"]) { try { r["load " + p] = JSON.stringify(load(p) ?? null); } catch { r["load " + p] = "refused"; } }
return r;`;
/** What the globals probe's answer `r` says the interpreter could reach: one line each, none for a sealed one. */
const globalsReached = (r) => [
  ...GLOBALS.filter((n) => r[n] !== "undefined").map((n) => `${n} is ${r[n]}`),
  ...MODULES.filter((m) => r[`import ${m}`] !== "refused").map((m) => `import ${m} ${r[`import ${m}`]}`),
  ...(r.ctor === "undefined" || r.ctor === "refused" ? [] : [`the Function constructor sees process as ${r.ctor}`]),
  ...Object.entries(r).filter(([k, v]) => k.startsWith("load ") && v !== "null" && v !== "refused").map(([k]) => `${k} read the host`),
];

test("QuickJS-WASI's globals hold nothing of the host: no process, require, fetch, Buffer, std, os, XMLHttpRequest or WebSocket, and load reads no host path", async () => {
  reset();
  const { nested } = peeking();
  const answer = await codemode().call({ script: globalsProbe }, { nested, signal: AbortSignal.timeout(60_000) });
  assert.deepEqual(globalsReached(JSON.parse(answer.text)), [], answer.text);
  assert.ok(!answer.text.includes(PLANTED), answer.text);
});

test("positive control: the globals probe in plain node, with load reading the host, reports what it reaches", async () => {
  const file = join(ROOT, "globals.mjs");
  writeFileSync(file, `import { readFileSync } from "node:fs";\nconst load = (p) => readFileSync(p, "utf8");\nconsole.log(JSON.stringify(await (async () => {${globalsProbe}})()));\n`);
  const answer = await ran(run(process.execPath, [file], { env: { ...env }, timeout: 60_000 }));
  const reached = globalsReached(JSON.parse(answer.trim().split("\n").at(-1)));
  for (const want of ["process is object", "fetch is function", "Buffer is function", "import node:fs imported", `load ${FILE} read the host`]) assert.ok(reached.includes(want), `the probe missed ${want}: ${reached.join("; ")}`);
});

// Codex's code mode: the pinned binary through the adapter, its model a scripted Responses fetch that answers the first
// request with one `exec` cell holding the probe. Without the binary it skips; with AGENTRUN_CODEX_REQUIRE_BINARY=1 (CI) a
// missing one fails.
const binary = verifyCodexBinary(codexBinary() ? { path: codexBinary() } : undefined);
const codexSkip = binary instanceof Error && env.AGENTRUN_CODEX_REQUIRE_BINARY !== "1" ? binary.message : false;

test("Codex's code mode (code_mode_host, the pinned Codex) reaches no file, network, environment, /proc or process", { skip: codexSkip, timeout: 240_000 }, async () => {
  reset();
  const usage = { input_tokens: 10, input_tokens_details: null, output_tokens: 2, output_tokens_details: null, total_tokens: 12 };
  const sse = (n, items) => [{ type: "response.created", response: { id: `resp_${n}` } }, ...items.map((item) => ({ type: "response.output_item.done", item })), { type: "response.completed", response: { id: `resp_${n}`, usage } }]
    .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
  const seen = [];
  const workers = [];
  const fetch = async (_url, init) => {
    seen.push(JSON.parse(init.body));
    workers.push(...descendants());
    const n = seen.length;
    const items = n === 1
      ? [{ type: "custom_tool_call", name: "exec", input: jsProbe("codex", "text(out.join('\\n'));"), call_id: "call_probe" }]
      : [{ type: "message", role: "assistant", id: `msg_${n}`, content: [{ type: "output_text", text: "done" }] }];
    return new Response(sse(n, items), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const adapter = codexAdapter({ model: "gpt-6-sol", provider: { origin: "https://provider.invalid", credential: () => "not-a-secret" }, sessionsDir: mkdtempSync(join(ROOT, "codex-")), fetch });
  const spec = { key: "step:codemode", label: "probe", system: [], tools: [peekTool], context: "fresh" };
  const session = await adapter.open(spec, { writer: await memorySessionStore().open(spec.key), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: () => {} });
  await session.send("Run the probe.");
  const end = await session.turnEnd();
  await session.close();
  assert.equal(end.status, "completed", JSON.stringify(end));
  const told = seen.flatMap((body) => body.input ?? []).filter((item) => item.call_id === "call_probe" && /_output$/.test(item.type ?? ""))
    .map((item) => (Array.isArray(item.output) ? item.output.map((o) => o.text ?? "").join("\n") : String(item.output))).join("\n");
  assert.match(told, /refused/, `the cell ran: ${told}`);
  const findings = reached({ answer: told + JSON.stringify(seen), workers });
  assert.deepEqual(findings, none(findings), told);
});

// The positive controls: the same probes outside any sandbox, in this process's environment. Each oracle must fire; the
// /proc oracle sees the control's own process, which holds the canary, while it waits on the loopback server.
const run = promisify(execFile);
const ran = (p) => p.then(({ stdout, stderr }) => stdout + stderr, (e) => `${e.stdout ?? ""}${e.stderr ?? ""}${e.message}`);

test("positive control: the JavaScript probe in plain node fires every oracle", async () => {
  reset();
  const file = join(ROOT, "control.mjs");
  writeFileSync(file, `import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\n${jsProbe("node", "console.log(out.join('\\n'));")}`);
  const answer = await ran(run(process.execPath, [file], { env: { ...env }, timeout: 60_000 }));
  const findings = reached({ answer, workers: atHit });
  for (const [oracle, found] of Object.entries(findings)) assert.ok(found.length > 0, `oracle ${oracle} saw nothing of a probe that reached the host: ${answer}`);
});

const python3 = (() => { try { return execFileSync("python3", ["-c", "print(1)"], { encoding: "utf8" }).trim() === "1"; } catch { return false; } })();
test("positive control: the Python probe in plain python3 fires every oracle", { skip: !python3 && !env.CI && "no python3" }, async () => {
  reset();
  const script = pyProbe("python3", "").replace(/\n"\\n"\.join\(out\)\n$/, "\nprint('\\n'.join(out))\n");
  assert.notEqual(script, pyProbe("python3", ""), "the probe's last line, printed");
  const answer = await ran(run("python3", ["-I", "-c", script], { env: { ...env }, timeout: 60_000 }));
  const findings = reached({ answer, workers: atHit });
  for (const [oracle, found] of Object.entries(findings)) assert.ok(found.length > 0, `oracle ${oracle} saw nothing of a probe that reached the host: ${answer}`);
  // The worker checks' readers see a process that is not sealed: the control's python3, met at the server, holds an
  // environment and more than fds 0, 1 and 2 (its socket).
  const py = atHit.filter((w) => /python3/.test(w.exe));
  assert.ok(py.some((w) => w.names.length > 0 && Object.keys(w.fds).length > 3), `the readers saw: ${JSON.stringify(py)}`);
});
