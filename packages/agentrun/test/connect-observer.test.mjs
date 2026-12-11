import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { observerCommand } from "../lib/connect.mjs";
import { stage } from "../scripts/pack-stage.mjs";

test("connect uses the saved login only at its enrolled destination", async t => {
  const config = await mkdtemp(join(tmpdir(), "connect-target-"));
  t.after(() => rm(config, { recursive: true, force: true }));
  const dir = join(config, "agentrun");
  await mkdir(dir);
  await writeFile(join(dir, "config.json"), JSON.stringify({ base_url: "https://qa.example/v2", api_key: "fake-test-key" }), { mode: 0o600 });
  const env = { XDG_CONFIG_HOME: config };
  const paired = observerCommand(["--workspace-id", "team"], env);
  assert.equal(paired.env.AGENTRUN_CONNECT_ENROLLMENT, "fake-test-key");
  assert.deepEqual(paired.args, ["connect", "--workspace-id", "team", "--origin", "https://qa.example", "--credential-env", "AGENTRUN_CONNECT_ENROLLMENT"]);
  const other = observerCommand(["--origin=https://elsewhere.example", "--workspace-id", "team"], env);
  assert.equal(other.env.AGENTRUN_CONNECT_ENROLLMENT, undefined);
  assert.ok(!other.args.includes("--credential-env"));
  assert.equal(observerCommand(["status"], { ...env, AGENTRUN_TOKEN: "fake-test-key" }).env.AGENTRUN_TOKEN, undefined);
  await writeFile(join(dir, "config.json"), "malformed sensitive contents");
  assert.throws(() => observerCommand([], env), error => /not valid JSON/.test(error.message) && !error.message.includes("sensitive"));
  assert.deepEqual(observerCommand(["daemon", "stop", "--state-dir", "/example"], env).args, ["daemon", "stop", "--state-dir", "/example"]);
});

test("the installed entry point renders connect help without a connector executable on PATH", async t => {
  const out = await mkdtemp(join(tmpdir(), "connect-package-"));
  t.after(() => rm(out, { recursive: true, force: true }));
  await stage(new URL("..", import.meta.url).pathname, out);
  const help = execFileSync(process.execPath, [join(out, "bin/agentrun.mjs"), "connect", "--help"],
    { encoding: "utf8", env: { PATH: out } });
  assert.match(help, /agentrun connect .*--origin/);
  for (const part of ["connector/agentrun_connector/__main__.py", "connector/requirements.txt", "lib/connect-bootstrap.py"]) {
    assert.ok((await readFile(join(out, part))).length);
  }
});
