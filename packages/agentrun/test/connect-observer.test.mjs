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
  const topHelp = execFileSync(process.execPath, [join(out, "bin/agentrun.mjs"), "help"],
    { encoding: "utf8", env: { PATH: out } });
  assert.doesNotMatch(topHelp, /agentrun connect .*Codex and Claude Code/);
  for (const agent of ["Claude Code", "Codex", "pi", "OpenCode", "Goose", "Cursor", "Antigravity", "Copilot"]) {
    assert.match(topHelp, new RegExp(`agentrun connect.*${agent}`));
  }
  for (const part of ["connector/agentrun_connector/__main__.py", "connector/agentrun_connector/secret_shapes.json", "connector/requirements.txt", "lib/connect-bootstrap.py"]) {
    assert.ok((await readFile(join(out, part))).length);
  }
});

test("staged observer files copied by connect-bootstrap load secret_shapes.json cleanly", async t => {
  const out = await mkdtemp(join(tmpdir(), "connect-bundle-"));
  const installed = await mkdtemp(join(tmpdir(), "connect-site-"));
  t.after(() => Promise.all([rm(out, { recursive: true, force: true }), rm(installed, { recursive: true, force: true })]));
  await stage(new URL("..", import.meta.url).pathname, out);
  const script = [
    "import importlib.util, shutil, sys",
    "from pathlib import Path",
    "bootstrap_path, source_dir, site_dir = map(Path, sys.argv[1:4])",
    "spec = importlib.util.spec_from_file_location('connect_bootstrap', bootstrap_path)",
    "mod = importlib.util.module_from_spec(spec)",
    "spec.loader.exec_module(mod)",
    "pkg = site_dir / 'agentrun_connector'",
    "pkg.mkdir(parents=True, exist_ok=True)",
    "files = mod.bundled_files(source_dir)",
    "assert any(f.name == 'secret_shapes.json' for f in files), 'secret_shapes.json not bundled'",
    "for f in files: shutil.copyfile(f, pkg / f.name)",
    "sys.path.insert(0, str(site_dir))",
    "import agentrun_connector.session_labels as labels",
    "assert labels.label('safe-title') == 'safe-title'",
  ].join("\n");
  execFileSync("python3", ["-I", "-c", script, join(out, "lib/connect-bootstrap.py"), join(out, "connector/agentrun_connector"), installed],
    { encoding: "utf8" });
});
