// Repeats two short Node processes and reads the threads of each one that does not end.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const FOR_MS = Number(process.env.FRESH_FOR_MS ?? 80_000);
const END_MS = 45_000;
const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const read = (path) => { try { return readFileSync(path, "utf8").trim(); } catch (error) { return error.code; } };

function threads(pid) {
  const lines = readdirSync(`/proc/${pid}/task`).map((id) => {
    const of = `/proc/${pid}/task/${id}`;
    return `${id} ${read(`${of}/comm`)} ${/State:\s+(.*)/.exec(read(`${of}/status`))?.[1]} wchan=${read(`${of}/wchan`)} syscall=${read(`${of}/syscall`)}`;
  });
  if (process.env.CI) {
    const got = spawnSync("sudo", ["-n", "gdb", "-p", String(pid), "-batch", "-ex", "set pagination off", "-ex", "thread apply all bt 40"], { encoding: "utf8", timeout: 25_000, maxBuffer: 64 << 20 });
    lines.push(got.stdout ?? "", (got.stderr ?? String(got.error)).slice(-1500));
  }
  return lines.join("\n");
}

/** Runs `make` over and over, `side` at once, until the time is over or three did not end. */
async function repeat(t, name, side, make) {
  const until = Date.now() + FOR_MS;
  const hung = [], took = [], codes = {};
  const one = async (n) => {
    const { argv, env, stdio, clean } = make(n);
    const began = Date.now();
    const child = spawn(process.execPath, argv, { env, stdio });
    const said = [];
    for (const from of [child.stdout, child.stderr]) from.on("data", (piece) => said.push(`+${Date.now() - began} ms ${piece}`));
    const ended = new Promise((done) => child.once("exit", (code, signal) => done(code ?? signal)));
    let timer;
    const code = await Promise.race([ended, new Promise((done) => { timer = setTimeout(done, END_MS, "hung"); })]);
    clearTimeout(timer);
    codes[code] = (codes[code] ?? 0) + 1;
    if (code === "hung") {
      hung.push(`${name}, process ${n}, not ended after ${END_MS} ms. It said:\n${said.join("")}\n${threads(child.pid)}`);
      child.kill("SIGKILL");
      await ended;
    } else took.push(Date.now() - began);
    clean?.();
  };
  let n = 0;
  await Promise.all(Array.from({ length: side }, async () => { while (Date.now() < until && hung.length < 1) await one(n++); }));
  took.sort((a, b) => a - b);
  t.diagnostic(`${name}: ${n} processes, ends ${JSON.stringify(codes)}, ms median ${took[took.length >> 1]}, longest ${took.at(-1)}`);
  assert.equal(hung.length, 0, hung.join("\n\n"));
}

export const freshProcesses = () => test("fresh processes end", { concurrency: true }, async (t) => {
  if (process.env.CI && spawnSync("which", ["gdb"]).status !== 0) t.diagnostic(`gdb: ${spawnSync("sh", ["-c", "(sudo -n apt-get install -y -q gdb || (sudo -n apt-get update -q && sudo -n apt-get install -y -q gdb)) 2>&1 | tail -2"], { encoding: "utf8", timeout: 40_000 }).stdout}`);
  const dir = mkdtempSync(join(tmpdir(), "fresh-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const base = { PATH: process.env.PATH, HOME: dir };
  const end = join(dir, "end.mjs");
  writeFileSync(end, `process.stderr.write("started\\n"); await import(${JSON.stringify(new URL("../dist/runner/run-child.js", import.meta.url).href)}); process.stderr.write("loaded\\n"); process.on("exit", () => process.stderr.write("exit\\n")); process.exit(0);\n`);
  await Promise.all([
    t.test("a run's program, ended once loaded", (t) => repeat(t, "run", 2, () => ({ argv: ["--import", at("../dist/secrets.js"), end], env: base, stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"] }))),
    t.test("an install through a dead proxy", (t) => repeat(t, "install", 1, (n) => {
      const data = join(dir, `data-${n}`);
      return { argv: [at("../dist/cli.js"), "install-harness", "antigravity", "--data", data], env: { ...base, HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9" }, stdio: ["ignore", "pipe", "pipe"], clean: () => rmSync(data, { recursive: true, force: true }) };
    })),
  ]);
});
