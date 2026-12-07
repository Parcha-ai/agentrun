import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// The image runs the check over stdin. Exercise its process scan on its own with a synthetic procfs.
const source = readFileSync(new URL("../docker/image-custody-check.mjs", import.meta.url), "utf8");
const scan = new Function("readFileSync", "readdirSync", "openSync", "closeSync", "process", "fail", "console",
  source.slice(source.indexOf("const HOLD_NOTHING"), source.indexOf("// The scan, as root")));

function checkPid(...snapshots) {
  const failures = [];
  const logs = [];
  let statReads = 0;
  const refused = (code) => { throw Object.assign(new Error(code), { code }); };
  function read(path) {
    const [, pid, entry] = /^\/proc\/(\d+)\/(\w+)$/.exec(path);
    if (pid === "3" && entry === "stat") statReads++;
    const snapshot = pid === "3" ? snapshots[Math.min(Math.max(0, statReads - 1), snapshots.length - 1)] : {};
    const { state = "R", start = 100, gone = false, maps, environ } = snapshot;
    if (gone) return refused("ENOENT");
    switch (entry) {
      case "stat": return Buffer.from(`${pid} (worker) ${state} ${"0 ".repeat(18)}${start} 0\n`);
      case "status": return Buffer.from(`Name:\tworker\nState:\t${state}\nUid:\t1000\t1000\t1000\t1000\n`);
      case "cmdline": return Buffer.from(pid === "2" ? "node\0dist/cli.js" : pid === "1" ? "tini" : "");
      case "maps": if (maps !== undefined) return Buffer.from(maps); break;
      case "environ": if (environ !== undefined) return Buffer.from(environ); break;
    }
    return refused("EACCES");
  }
  scan(read, (path) => path === "/proc" ? ["1", "2", "3"] : read(path), read, () => {},
    { pid: 99, getuid: () => 1000 }, (line) => failures.push(line), { log: (line) => logs.push(line) });
  return { failures, logs };
}

test("a readable nonempty process map fails the custody scan", () => {
  const { failures } = checkPid({ maps: "memory map entry\n" });
  assert.match(failures.join("\n"), /reads pid 3 \(\)'s maps/);
});

test("a running process with an empty map is logged and skipped", () => {
  const { failures, logs } = checkPid({ state: "R", maps: "" });
  assert.deepEqual(failures, []);
  assert.match(logs.join("\n"), /pid 3 .*State R.*worker.*empty maps/);
});

test("an exited process with an empty map is logged and skipped", () => {
  const { failures, logs } = checkPid({ state: "Z", maps: "" });
  assert.deepEqual(failures, []);
  assert.match(logs.join("\n"), /pid 3 .*State Z.*worker.*empty maps/);
});

test("a process that vanishes during the scan is logged and skipped", () => {
  const { failures, logs } = checkPid({}, { gone: true });
  assert.deepEqual(failures, []);
  assert.match(logs.join("\n"), /pid 3 .*exited/);
});

test("a reused PID is checked again with the replacement process's entries", () => {
  const readable = checkPid({}, { start: 200, environ: "NAME=value" });
  assert.match(readable.failures.join("\n"), /reads pid 3 \(\)'s environ/);
  const refusing = checkPid({ maps: "memory map entry\n" }, { start: 200 });
  assert.deepEqual(refusing.failures, []);
  assert.match(refusing.logs.join("\n"), /pid 3 .*changed/);
});

test("an empty map leaves readable environment entries in the verdict", () => {
  const { failures } = checkPid({ maps: "", environ: "NAME=value" });
  assert.match(failures.join("\n"), /reads pid 3 \(\)'s environ$/);
});
