// The jailed script host against the jail's memory limits. A codemode script's child runs under the jail's RLIMIT_DATA
// (runas/jail/main.go defaultData: its writable memory) and RLIMIT_AS (defaultMemory: its address space, a sanity cap);
// script-jail.ts passes neither --data nor --memory. Past either, V8 can't map what a new isolate needs (a Worker's code
// range, which it maps writable, or its reservations) and the host dies before it is ready, with no error a script can
// catch, so a Node or engine upgrade that grows the host past a limit ends every jailed script of that language at its
// start. Here each language's script runs in the real host, started as script-jail.ts starts it: through the real jail
// where one is built (AGENTRUN_SCRIPT_JAIL_PATH, CI's runas job), else through a stand-in that sets the same limits and
// execs the host. Its VmData and VmPeak are read while the script waits on a tool call, and the room left under each
// limit must hold one more Worker of this Node's, and 1 GiB at the least: Monty's pool starts one Worker, and the next
// one, or a code range of the same order, is what an upgrade adds. A script that asks for more memory than codemode
// gives it fails at the engine's own limit, in the engine's words, never by the host's death.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";

const { metaTools } = await import("../dist/runner/meta-tools.js");
const { keepWarmChild, SCRIPT_JAIL_ENV, SCRIPT_JAIL_PATH_ENV } = await import("../dist/runner/script-jail.js");

const GiB = 2 ** 30;
/** The least room a host's start leaves under a limit, whatever one Worker costs on this Node. */
const ROOM_MIN = GiB;
const REAL = process.env[SCRIPT_JAIL_PATH_ENV] || undefined;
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

/** The limits a script's child runs under: the jail's defaults, since script-jail.ts passes the jail neither --data nor
 *  --memory. `data`: RLIMIT_DATA; `as`: RLIMIT_AS; in bytes. */
function jailLimits() {
  const host = readFileSync(new URL("../src/runner/script-jail.ts", import.meta.url), "utf8");
  for (const flag of ['"--memory"', '"--data"']) assert.ok(!host.includes(flag), `script-jail.ts passes the jail ${flag} now: read the limit from there`);
  const jail = readFileSync(new URL("../runas/jail/main.go", import.meta.url), "utf8");
  const read = (name) => {
    const found = jail.match(new RegExp(`^\\s*${name}\\s*=\\s*(\\d+)\\s*<<\\s*(\\d+)\\s*$`, "m"));
    assert.ok(found, `runas/jail/main.go says ${name} = N << M`);
    return Number(found[1]) * 2 ** Number(found[2]);
  };
  return { data: read("defaultData"), as: read("defaultMemory") };
}

/** One Worker's cost on this Node, started as the host's engines start theirs (under --disable-wasm-trap-handler): its
 *  address space (VmSize) and its writable memory (VmData) once one Worker is online, less each before it. */
function workerCost() {
  const code = `
    import { Worker } from "node:worker_threads";
    import { readFileSync } from "node:fs";
    const read = () => Object.fromEntries(["VmSize", "VmData"].map((name) => [name, Number(readFileSync("/proc/self/status", "utf8").match(new RegExp(name + ":\\\\s+(\\\\d+)"))[1]) * 1024]));
    const before = read();
    const worker = new Worker("setInterval(() => {}, 1000)", { eval: true });
    await new Promise((resolve) => worker.once("online", resolve));
    const after = read();
    console.log(JSON.stringify({ as: after.VmSize - before.VmSize, data: after.VmData - before.VmData }));
    process.exit(0);`;
  const out = spawnSync(process.execPath, ["--disable-wasm-trap-handler", "--input-type=module", "-e", code], { encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
  return JSON.parse(out.stdout.trim());
}

/** A stand-in for the jail's exec: what it confines aside, the program runs under RLIMIT_DATA `data` and RLIMIT_AS `as`,
 *  as the jail execs it. A limit it cannot set (one past an inherited hard limit) stops it before the program runs, so
 *  no room is measured against a limit the program does not have. */
function standIn({ data, as }) {
  const path = join(dir, `jail-${data}-${as}`);
  writeFileSync(path, `#!/bin/sh\nset -e\nwhile [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done\nshift\nulimit -d ${Math.floor(data / 1024)}\nulimit -v ${Math.floor(as / 1024)}\nexec "$@"\n`);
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

/** Process `pid`'s writable memory (VmData) and the most address space it has held (VmPeak), in bytes. */
function memoryOf(pid) {
  const status = readFileSync(`/proc/${pid}/status`, "utf8");
  const field = (name) => Number(status.match(new RegExp(`^${name}:\\s+(\\d+) kB$`, "m"))[1]) * 1024;
  return { data: field("VmData"), peak: field("VmPeak") };
}

const SCRIPTS = { javascript: 'await tools.read_file({}); return "done";', python: 'await tools.read_file({})\nreturn "done"' };
/** A script that asks for about 3 GB, far past codemode's 256 MiB: the engine's limit ends it. */
const HOGS = {
  javascript: "const kept = []; for (let i = 0; i < 4000; i++) kept.push(new Array(100000).fill(i)); return kept.length;",
  python: "kept = [[i] * 100000 for i in range(4000)]\nreturn len(kept)",
};

/** `script` in `language` run jailed through `binary`, in a new child: its answer, and the child's memory while it
 *  waited on a tool call. */
async function runIn(binary, language, script = SCRIPTS[language]) {
  process.env[SCRIPT_JAIL_ENV] = "required";
  process.env[SCRIPT_JAIL_PATH_ENV] = binary;
  keepWarmChild(false);
  const seen = [];
  const tool = { name: "read_file", description: "Read.", inputSchema: { type: "object", properties: {} }, replay: "never", call: async () => ({ text: "ran" }) };
  const codemode = metaTools({ tools: () => [tool], granted: async () => true, codemode: true, discovery: { search: false, call: false } })[0];
  const nested = {
    call: async (name) => (seen.push(...hosts().map(memoryOf)), { text: `${name} ran`, fresh: true }),
    memo: async (_key, value) => value,
  };
  const answer = await codemode.call({ script, ...(language === "python" ? { language } : {}) }, { signal: new AbortController().signal, nested });
  return { answer, seen };
}

for (const language of ["javascript", "python"]) {
  test(`a ${language} script completes in the script host under the jail's limits, with room left under each for one more Worker and 1 GiB at the least`, { skip: linuxOnly, timeout: 60_000 }, async (t) => {
    const limits = jailLimits();
    const worker = workerCost();
    const { answer, seen } = await runIn(REAL ?? standIn(limits), language);
    assert.equal(answer.structured, "done", `the ${language} host did not complete its script under RLIMIT_DATA ${gib(limits.data)} and RLIMIT_AS ${gib(limits.as)}: ${answer.text}`);
    assert.equal(seen.length, 1, `one ${language} host while the script ran`);
    const [{ data, peak }] = seen;
    const room = { data: limits.data - data, as: limits.as - peak };
    t.diagnostic(`${language} on Node ${process.version} via ${REAL ? "the jail" : "a stand-in"}: VmData ${gib(data)} under ${gib(limits.data)} (room ${gib(room.data)}; one Worker ${gib(worker.data)}), VmPeak ${gib(peak)} under ${gib(limits.as)} (room ${gib(room.as)}; one Worker ${gib(worker.as)})`);
    for (const [limit, name] of [["data", "RLIMIT_DATA"], ["as", "RLIMIT_AS"]]) {
      const margin = Math.max(ROOM_MIN, worker[limit]);
      assert.ok(room[limit] >= margin, `${language}: room ${gib(room[limit])} under the jail's ${name} ${gib(limits[limit])} is less than ${gib(margin)} (one Worker on Node ${process.version}: ${gib(worker[limit])}; 1 GiB at the least)`);
    }
  });

  // The engine's limit binds first: a script past codemode's memory fails in its engine's words, and the host lives to
  // say so (a host that died would answer that the sandbox failed, or that Monty's worker exited).
  test(`a ${language} script that asks for more memory than codemode gives fails at its engine's limit, in its words, under the jail's limits`, { skip: linuxOnly, timeout: 60_000 }, async () => {
    const { answer } = await runIn(REAL ?? standIn(jailLimits()), language, HOGS[language]);
    assert.equal(answer.isError, true, answer.text);
    assert.match(answer.text, language === "python" ? /MemoryError: memory limit exceeded/ : /The script failed: out of memory/);
    assert.doesNotMatch(answer.text, /Remote sandbox failed|worker exited|can't jail scripts/);
  });
}

// What the limits guard against, so a failed start is known when it comes: under an address space too small for
// Node's own reservations the host dies before it is ready, and the script fails in words. Nothing passes, and nothing
// hangs. 512 MiB is below what Node needs on either architecture; a limit between that and the host's peak is no fixed
// failure, since Node 24 shrinks its reservations to fit (a Python host starts under 2 GiB on arm64, not on x64).
test("a Python host started under too little address space fails its script, never completes it", { skip: linuxOnly, timeout: 60_000 }, async () => {
  const { answer, seen } = await runIn(standIn({ data: jailLimits().data, as: 512 * 2 ** 20 }), "python");
  assert.notEqual(answer.structured, "done");
  assert.equal(answer.isError, true, answer.text);
  assert.match(answer.text, /can't jail scripts/);
  assert.deepEqual(seen, [], "no tool call ran");
});
