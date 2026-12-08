// docker/exec-only-probe.mjs, the launcher's start-up check that a program its user may execute and not read starts
// non-dumpable: it starts one as a child and opens the child's environment as the same uid, and passes only on EACCES.
// The image's 0711 node cannot be built here, so the check is run on a child this user can read (this Node), which it must
// fail, and on a child that clears its own dumpable flag (python3, prctl(PR_SET_DUMPABLE, 0)), which it must pass.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const PROBE = fileURLToPath(new URL("../docker/exec-only-probe.mjs", import.meta.url));
const linux = process.platform === "linux";
const python = spawnSync("python3", ["-c", "pass"]).status === 0;
const env = { PATH: process.env.PATH ?? "/usr/bin:/bin" };
const run = (probe, ...args) => spawnSync(process.execPath, [probe, ...args], { encoding: "utf8", env, timeout: 30_000 });

const withNonDumpable = async (use) => {
  const dir = await mkdtemp(join(tmpdir(), "exec-only-"));
  try {
    const script = join(dir, "nd.py");
    await writeFile(script, "import ctypes, time\nctypes.CDLL(None).prctl(4, 0, 0, 0, 0)\ntime.sleep(10)\n");
    return await use(script);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

test("the exec-only probe fails a child its user can read, naming that its environment and the canary were read, never the canary's value", { skip: !linux && "/proc is Linux's", timeout: 60_000 }, () => {
  const result = run(PROBE);
  assert.equal(result.status, 1, `${result.stdout}${result.stderr}`);
  assert.match(result.stderr, /^exec-only probe: FAIL \S+ as uid \d+: another process of its uid read its environment, the canary EXEC_ONLY_PROBE_CANARY in it \(\d+ bytes\)$/m);
  assert.ok(!result.stderr.includes("not-a-secret-canary"), "the canary's value is not printed");
});

test("the exec-only probe passes a child that is non-dumpable, on EACCES for its environment and fd/1", { skip: (!linux && "/proc is Linux's") || (!python && "no python3"), timeout: 60_000 }, async () => {
  await withNonDumpable((script) => {
    const result = run(PROBE, "--settle-ms=400", "python3", script);
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
    assert.match(result.stdout, /^exec-only probe: PASS .* \(EACCES\)$/m);
  });
});

test("the exec-only probe fails on any other outcome than EACCES, a child already gone included", { skip: !linux && "/proc is Linux's", timeout: 60_000 }, () => {
  const result = run(PROBE, "--settle-ms=400", "/bin/true");
  assert.equal(result.status, 1, `${result.stdout}${result.stderr}`);
  assert.match(result.stderr, /another process of its uid failed with E\w+, not EACCES$/m);
});

// A mutant changes what the probe accepts. Each must pass where the probe fails, so that the tests above would catch it.
const mutate = async (from, to, use) => {
  const dir = await mkdtemp(join(tmpdir(), "exec-only-mutant-"));
  try {
    const source = await readFile(PROBE, "utf8");
    assert.ok(source.includes(from), `the probe has ${from}`);
    const path = join(dir, "probe.mjs");
    await writeFile(path, source.replace(from, to));
    return await use(path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

test("a probe that accepts a read of the environment passes a readable child, so the first test catches it", { skip: !linux && "/proc is Linux's", timeout: 60_000 }, async () => {
  await mutate('if (answer !== "EACCES") {', 'if (answer.startsWith("failed")) {', (path) => {
    const result = run(path);
    assert.equal(result.status, 0, `the mutant must exit 0 on a readable child: ${result.stderr}`);
  });
});

test("a probe that accepts any error as a refusal passes a gone child, so the third test catches it", { skip: !linux && "/proc is Linux's", timeout: 60_000 }, async () => {
  await mutate('if (answer !== "EACCES") {', 'if (answer.startsWith("read")) {', (path) => {
    const result = run(path, "--settle-ms=400", "/bin/true");
    assert.equal(result.status, 0, `the mutant must exit 0 on a gone child: ${result.stderr}`);
  });
});
