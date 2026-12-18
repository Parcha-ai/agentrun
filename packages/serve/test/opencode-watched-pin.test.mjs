// OpenCode's server starts under the parent watch: setpriv execs it in place (the pid spawned is OpenCode's), the shim
// forks it (the pid spawned is the shim's, and OpenCode is its child). The pid handed to the model proxy (onSpawn, its
// admitProcess) is the process OpenCode runs in either way: under setpriv the spawned pid itself, at once; under the
// shim the shim's child, once it shows. The server is the fake OpenCode (fixtures/fake-opencode-serve.mjs).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PARENT_WATCH_SHIM, parentWatchHere } from "@parcha/agentrun-kernel/host";
import { startOpenCodeServer } from "../dist/harness-opencode/host/server.js";

const FAKE = fileURLToPath(new URL("./fixtures/fake-opencode-serve.mjs", import.meta.url));
const linux = process.platform === "linux" && (() => { try { return readFileSync("/proc/self/stat", "utf8") !== ""; } catch { return false; } })();

/** The parent of `pid` and its command line, read from /proc. */
function processOf(pid) {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  return { ppid: Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]), argv: readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0") };
}

for (const how of ["shim", "pdeathsig"]) {
  const under = how === "shim" ? "the parent-watch shim, which forks it" : "setpriv, which execs it in place";
  test(`(started under ${under}) the pid handed to the model proxy is the process OpenCode runs in`, { skip: (!linux && "reads /proc (Linux)") || (how === "pdeathsig" && parentWatchHere() !== "pdeathsig" && "no setpriv with --pdeathsig here"), timeout: 30_000 }, async (t) => {
    const told = [];
    const ac = new AbortController();
    t.after(() => ac.abort());
    const started = await startOpenCodeServer({ command: process.execPath, args: [FAKE], cwd: mkdtempSync(join(tmpdir(), "oc-pin-")), env: {}, password: "pw", parentWatch: how, signal: ac.signal, onSpawn: (pid) => told.push(pid) });
    assert.equal(started.kind, "listening", started.error?.message);
    const { server } = started;
    t.after(() => server.kill());
    assert.equal(told.length, 1, "told once");
    if (how === "pdeathsig") {
      assert.equal(told[0], server.pid, "the spawned pid itself, as a number, at once");
      return;
    }
    assert.ok(told[0] instanceof Promise, "looked for: the shim forks it");
    const pid = await told[0];
    assert.notEqual(pid, server.pid, "not the shim");
    assert.equal(processOf(pid).ppid, server.pid, "the shim's child");
    assert.ok(processOf(server.pid).argv.includes(PARENT_WATCH_SHIM), "the spawned pid is the shim");
    assert.ok(processOf(pid).argv.includes(FAKE), `it runs OpenCode: ${JSON.stringify(processOf(pid).argv)}`);
  });
}
