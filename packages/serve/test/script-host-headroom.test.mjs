// The jailed script host's address space against the jail's backstop. A codemode script's child runs under the jail's
// RLIMIT_AS (runas/jail/main.go defaultMemory; script-jail.ts passes no --memory). Past it, V8 can't reserve what a new
// isolate needs (a Worker's code range, say) and the host dies before it is ready, with no error a script can catch, so
// a Node or engine upgrade that grows the host's reservations past the backstop ends every jailed script of that
// language at its start. Here each language's script runs in the real host, started as script-jail.ts starts it: through
// the real jail where one is built (AGENTRUN_SCRIPT_JAIL_PATH, CI's runas job), else through a stand-in that sets the
// same RLIMIT_AS and execs the host. Its VmPeak is read while the script waits on a tool call, and the room left
// (backstop - peak) must hold one more Worker of this Node's, and 1 GiB at the least: Monty's pool starts one Worker, and
// the next one, or a code range of the same order, is what an upgrade adds.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";

const { metaTools } = await import("../dist/runner/meta-tools.js");
const { keepWarmChild, SCRIPT_JAIL_ENV, SCRIPT_JAIL_PATH_ENV } = await import("../dist/runner/script-jail.js");

const GiB = 2 ** 30;
/** The least room a host's start leaves under its limit, whatever one Worker costs on this Node. */
const ROOM_MIN = GiB;
const REAL = process.env[SCRIPT_JAIL_PATH_ENV];
const was = { mode: process.env[SCRIPT_JAIL_ENV], path: REAL };
const linuxOnly = process.platform !== "linux" && "a jail is Linux's";
const dir = mkdtempSync(join(tmpdir(), "script-host-headroom-"));
const gib = (bytes) => `${(bytes / GiB).toFixed(3)} GiB`;

afterEach(() => {
  keepWarmChild(false);
  for (const [name, value] of [[SCRIPT_JAIL_ENV, was.mode], [SCRIPT_JAIL_PATH_ENV, was.path]]) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});
after(() => {
  keepWarmChild(true);
  rmSync(dir, { recursive: true, force: true });
});

/** The RLIMIT_AS a script's child runs under: the jail's default, since script-jail.ts passes the jail no --memory. */
function backstop() {
  const host = readFileSync(new URL("../src/runner/script-jail.ts", import.meta.url), "utf8");
  assert.ok(!host.includes('"--memory"'), "script-jail.ts passes the jail --memory now: read the backstop from there");
  const jail = readFileSync(new URL("../runas/jail/main.go", import.meta.url), "utf8");
  const found = jail.match(/^\s*defaultMemory\s*=\s*(\d+)\s*<<\s*(\d+)\s*$/m);
  assert.ok(found, "runas/jail/main.go says defaultMemory = N << M");
  return Number(found[1]) * 2 ** Number(found[2]);
}

/** One Worker's address space on this Node, started as the host's engines start theirs (under
 *  --disable-wasm-trap-handler): VmSize once one Worker is online, less VmSize before it. */
function workerCost() {
  const code = `
    import { Worker } from "node:worker_threads";
    import { readFileSync } from "node:fs";
    const size = () => Number(readFileSync("/proc/self/status", "utf8").match(/VmSize:\\s+(\\d+)/)[1]) * 1024;
    const before = size();
    const worker = new Worker("setInterval(() => {}, 1000)", { eval: true });
    await new Promise((resolve) => worker.once("online", resolve));
    console.log(size() - before);
    process.exit(0);`;
  const out = spawnSync(process.execPath, ["--disable-wasm-trap-handler", "--input-type=module", "-e", code], { encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
  return Number(out.stdout.trim());
}

/** A stand-in for the jail's exec: what it confines aside, the program runs under RLIMIT_AS `limit`, as the jail execs it. */
function standIn(limit) {
  const path = join(dir, `jail-${limit}`);
  writeFileSync(path, `#!/bin/sh\nwhile [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done\nshift\nulimit -v ${Math.floor(limit / 1024)}\nexec "$@"\n`);
  chmodSync(path, 0o755);
  return path;
}

/** This process's children that are a script host, by pid. */
function hosts() {
  return readdirSync(`/proc/${process.pid}/task`)
    .flatMap((task) => readFileSync(`/proc/${process.pid}/task/${task}/children`, "utf8").trim().split(/\s+/).filter(Boolean))
    .filter((pid) => {
      try {
        return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").some((arg) => arg.endsWith("/script-host.js"));
      } catch {
        return false;
      }
    });
}

const vmPeak = (pid) => Number(readFileSync(`/proc/${pid}/status`, "utf8").match(/^VmPeak:\s+(\d+) kB$/m)[1]) * 1024;

const SCRIPTS = { javascript: 'await tools.read_file({}); return "done";', python: 'await tools.read_file({})\nreturn "done"' };

/** `language`'s script run jailed through `binary`, in a new child: its answer, and the child's VmPeak while it waited on
 *  its tool call. */
async function runIn(binary, language) {
  process.env[SCRIPT_JAIL_ENV] = "required";
  process.env[SCRIPT_JAIL_PATH_ENV] = binary;
  keepWarmChild(false);
  const peaks = [];
  const tool = { name: "read_file", description: "Read.", inputSchema: { type: "object", properties: {} }, replay: "never", call: async () => ({ text: "ran" }) };
  const codemode = metaTools({ tools: () => [tool], granted: async () => true, codemode: true, discovery: { search: false, call: false } })[0];
  const nested = {
    call: async (name) => (peaks.push(...hosts().map(vmPeak)), { text: `${name} ran`, fresh: true }),
    memo: async (_key, value) => value,
  };
  const answer = await codemode.call({ script: SCRIPTS[language], ...(language === "python" ? { language } : {}) }, { signal: new AbortController().signal, nested });
  return { answer, peaks };
}

for (const language of ["javascript", "python"]) {
  test(`a ${language} script completes in the script host under the jail's address-space backstop, with room left for one more Worker and 1 GiB at the least`, { skip: linuxOnly, timeout: 60_000 }, async (t) => {
    const limit = backstop();
    const worker = workerCost();
    const margin = Math.max(ROOM_MIN, worker);
    const { answer, peaks } = await runIn(REAL ?? standIn(limit), language);
    assert.equal(answer.structured, "done", `the ${language} host did not complete its script under ${gib(limit)}: ${answer.text}`);
    assert.equal(peaks.length, 1, `one ${language} host while the script ran`);
    const headroom = limit - peaks[0];
    t.diagnostic(`${language} on Node ${process.version} via ${REAL ? "the jail" : "a stand-in"}: VmPeak ${gib(peaks[0])} under ${gib(limit)}, headroom ${gib(headroom)}; one Worker ${gib(worker)}`);
    assert.ok(headroom >= margin, `${language}: headroom ${gib(headroom)} under the jail's ${gib(limit)} is less than ${gib(margin)} (one Worker on Node ${process.version}: ${gib(worker)}; 1 GiB at the least)`);
  });
}

// What the backstop guards against, so a failed start is known when it comes: under an address space too small for
// Node's own reservations the host dies before it is ready, and the script fails in words. Nothing passes, and nothing
// hangs. 512 MiB is below what Node needs on either architecture; a limit between that and the host's peak is no fixed
// failure, since Node 24 shrinks its reservations to fit (a Python host starts under 2 GiB on arm64, not on x64).
test("a Python host started under too little address space fails its script, never completes it", { skip: linuxOnly, timeout: 60_000 }, async () => {
  const { answer, peaks } = await runIn(standIn(512 * 2 ** 20), "python");
  assert.notEqual(answer.structured, "done");
  assert.equal(answer.isError, true, answer.text);
  assert.match(answer.text, /can't jail scripts/);
  assert.deepEqual(peaks, [], "no tool call ran");
});
