import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { observerCommand, stateDirOf } from "../lib/connect.mjs";
import { stage } from "../scripts/pack-stage.mjs";

test("connect uses the saved login only at its enrolled destination", async t => {
  const config = await mkdtemp(join(tmpdir(), "connect-target-"));
  t.after(() => rm(config, { recursive: true, force: true }));
  const dir = join(config, "agentrun");
  await mkdir(dir);
  await writeFile(join(dir, "config.json"), JSON.stringify({ base_url: "https://QA.EXAMPLE:443/v2", api_key: "fake-test-key" }), { mode: 0o600 });
  const env = { XDG_CONFIG_HOME: config };
  const paired = observerCommand(["--workspace-id", "team"], env);
  assert.equal(paired.env.AGENTRUN_CONNECT_ENROLLMENT, "fake-test-key");
  assert.deepEqual(paired.args, ["connect", "--workspace-id", "team", "--origin", "https://QA.EXAMPLE:443", "--credential-env", "AGENTRUN_CONNECT_ENROLLMENT"]);
  const other = observerCommand(["--origin=https://elsewhere.example", "--workspace-id", "team"], env);
  assert.equal(other.env.AGENTRUN_CONNECT_ENROLLMENT, undefined);
  assert.ok(!other.args.includes("--credential-env"));
  assert.equal(observerCommand(["status"], { ...env, AGENTRUN_TOKEN: "fake-test-key" }).env.AGENTRUN_TOKEN, undefined);
  await writeFile(join(dir, "config.json"), "malformed sensitive contents");
  assert.throws(() => observerCommand([], env), error => /not valid JSON/.test(error.message) && !error.message.includes("sensitive"));
  assert.deepEqual(observerCommand(["daemon", "stop", "--state-dir", "/example"], env).args, ["daemon", "stop", "--state-dir", "/example"]);
});

test("disconnect forwards the saved login only when it matches the enrolled connection origin, and explicit --origin wins", async t => {
  const root = await mkdtemp(join(tmpdir(), "disconnect-target-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, "xdg");
  const home = join(root, "home");
  await mkdir(join(config, "agentrun"), { recursive: true, mode: 0o700 });
  await mkdir(join(home, ".agentrun"), { recursive: true, mode: 0o700 });
  await writeFile(join(config, "agentrun", "config.json"), JSON.stringify({ base_url: "https://qa.example/v2", api_key: "fake-test-key" }), { mode: 0o600 });
  const env = { XDG_CONFIG_HOME: config, HOME: home };

  // No enrolled connection yet: do not forward the saved login or inject --origin.
  const empty = observerCommand(["disconnect"], env);
  assert.equal(empty.env.AGENTRUN_CONNECT_ENROLLMENT, undefined);
  assert.deepEqual(empty.args, ["disconnect"]);

  // URL parsing recognizes a mixed-case host and its default port as the same origin.
  await writeFile(join(home, ".agentrun", "config.json"), JSON.stringify({ connector_id: "conn_1", origin: "https://QA.EXAMPLE:443", workspace_id: "team" }), { mode: 0o600 });
  const sameDefault = observerCommand(["disconnect"], env);
  assert.equal(sameDefault.env.AGENTRUN_CONNECT_ENROLLMENT, "fake-test-key");
  assert.deepEqual(sameDefault.args, ["disconnect", "--origin", "https://QA.EXAMPLE:443", "--credential-env", "AGENTRUN_CONNECT_ENROLLMENT"]);

  // Explicit --state-dir enrolled at the same origin also works with AGENTRUN_BASE_URL + AGENTRUN_API_KEY.
  const matchingState = join(root, "state-matching");
  await mkdir(matchingState, { mode: 0o700 });
  await writeFile(join(matchingState, "config.json"), JSON.stringify({ connector_id: "conn_2", origin: "https://env.example", workspace_id: "team" }), { mode: 0o600 });
  const fromEnv = observerCommand(["disconnect", "--state-dir", matchingState], { ...env, AGENTRUN_BASE_URL: "https://env.example/api/v2", AGENTRUN_API_KEY: "test-key" });
  assert.equal(fromEnv.env.AGENTRUN_CONNECT_ENROLLMENT, "test-key");
  assert.equal(fromEnv.env.AGENTRUN_API_KEY, undefined);
  assert.deepEqual(fromEnv.args, ["disconnect", "--state-dir", matchingState, "--origin", "https://env.example", "--credential-env", "AGENTRUN_CONNECT_ENROLLMENT"]);

  // Tilde expansion supports ~, ~/..., and ~<current-user>/..., while failing closed for other users.
  const tildeState = join(home, "custom-state");
  await mkdir(tildeState, { mode: 0o700 });
  await writeFile(join(tildeState, "config.json"), JSON.stringify({ connector_id: "conn_tilde", origin: "https://qa.example", workspace_id: "team" }), { mode: 0o600 });
  const viaTilde = observerCommand(["disconnect", "--state-dir", "~/custom-state"], env);
  assert.equal(viaTilde.env.AGENTRUN_CONNECT_ENROLLMENT, "fake-test-key");
  assert.deepEqual(viaTilde.args, ["disconnect", "--state-dir", "~/custom-state", "--origin", "https://qa.example", "--credential-env", "AGENTRUN_CONNECT_ENROLLMENT"]);
  const me = userInfo();
  assert.equal(stateDirOf(["--state-dir", `~${me.username}/.agentrun`], env), join(me.homedir, ".agentrun"));
  assert.equal(stateDirOf(["--state-dir", `~${me.username}`], env), me.homedir);
  assert.equal(stateDirOf(["--state-dir", `~${me.username}-other/.agentrun`], env), undefined);
  assert.equal(observerCommand(["disconnect", "--state-dir", `~${me.username}-other/.agentrun`], env).env.AGENTRUN_CONNECT_ENROLLMENT, undefined);

  // A host with the saved host as its prefix is still a different origin: never forward the saved login's token or origin.
  const otherState = join(root, "state-other");
  await mkdir(otherState, { mode: 0o700 });
  await writeFile(join(otherState, "config.json"), JSON.stringify({ connector_id: "conn_3", origin: "https://qa.example.evil.test", workspace_id: "team" }), { mode: 0o600 });
  const mismatched = observerCommand(["disconnect", "--state-dir", otherState], env);
  assert.equal(mismatched.env.AGENTRUN_CONNECT_ENROLLMENT, undefined);
  assert.deepEqual(mismatched.args, ["disconnect", "--state-dir", otherState]);

  // Explicit --origin still wins over the enrolled state: non-matching explicit --origin forwards no key,
  // and matching explicit --origin forwards the key without duplicating --origin.
  const explicitOther = observerCommand(["disconnect", "--origin", "https://elsewhere.example"], env);
  assert.equal(explicitOther.env.AGENTRUN_CONNECT_ENROLLMENT, undefined);
  assert.deepEqual(explicitOther.args, ["disconnect", "--origin", "https://elsewhere.example"]);
  const explicitSame = observerCommand(["disconnect", "--state-dir", otherState, "--origin=https://qa.example"], env);
  assert.equal(explicitSame.env.AGENTRUN_CONNECT_ENROLLMENT, "fake-test-key");
  assert.deepEqual(explicitSame.args, ["disconnect", "--state-dir", otherState, "--origin=https://qa.example", "--credential-env", "AGENTRUN_CONNECT_ENROLLMENT"]);

  // Explicit credential flags suppress forwarding and do not inject --origin.
  const withFile = observerCommand(["disconnect", "--credential-file", "/example/key.json"], env);
  assert.equal(withFile.env.AGENTRUN_CONNECT_ENROLLMENT, undefined);
  assert.deepEqual(withFile.args, ["disconnect", "--credential-file", "/example/key.json"]);

  // A symlinked state directory, or a real directory reached through a symlinked parent, never causes saved key forwarding.
  const linkedState = join(root, "state-link");
  await symlink(join(home, ".agentrun"), linkedState);
  assert.equal(observerCommand(["disconnect", "--state-dir", linkedState], env).env.AGENTRUN_CONNECT_ENROLLMENT, undefined);
  const realParent = join(root, "real-parent");
  const nestedState = join(realParent, "state");
  await mkdir(nestedState, { recursive: true, mode: 0o700 });
  await writeFile(join(nestedState, "config.json"), JSON.stringify({ connector_id: "conn_nested", origin: "https://qa.example", workspace_id: "team" }), { mode: 0o600 });
  const linkedParent = join(root, "parent-link");
  await symlink(realParent, linkedParent);
  assert.equal(observerCommand(["disconnect", "--state-dir", join(linkedParent, "state")], env).env.AGENTRUN_CONNECT_ENROLLMENT, undefined);
  const wideState = join(root, "state-wide");
  await mkdir(wideState, { mode: 0o755 });
  await chmod(wideState, 0o755);
  await writeFile(join(wideState, "config.json"), JSON.stringify({ connector_id: "conn_4", origin: "https://qa.example", workspace_id: "team" }), { mode: 0o600 });
  assert.equal(observerCommand(["disconnect", "--state-dir", wideState], env).env.AGENTRUN_CONNECT_ENROLLMENT, undefined);
});

test("the installed entry point renders connect help without a connector executable on PATH", async t => {
  const out = await mkdtemp(join(tmpdir(), "connect-package-"));
  t.after(() => rm(out, { recursive: true, force: true }));
  await stage(new URL("..", import.meta.url).pathname, out);
  const help = execFileSync(process.execPath, [join(out, "bin/agentrun.mjs"), "connect", "--help"],
    { encoding: "utf8", env: { PATH: out } });
  assert.match(help, /agentrun connect .*--origin/);
  assert.match(help, /--pass-env NAME/);
  const args = ["--allow-remote-commands", "--pass-env", "CUSTOM", "--pass-env", "OPENAI_API_KEY"];
  const command = observerCommand(args, { XDG_CONFIG_HOME: out, CUSTOM: "sample" });
  assert.deepEqual(command.args.slice(0, 1 + args.length), ["connect", ...args]);
  assert.equal(command.env.CUSTOM, "sample");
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

test("connect passes proxy settings to the connector", () => {
  const settings = { HTTPS_PROXY: "proxy.invalid", NO_PROXY: "direct.invalid", https_proxy: "other.invalid", no_proxy: "*" };
  const { env } = observerCommand(["--origin", "https://example.invalid"], settings);
  for (const [name, value] of Object.entries(settings)) assert.equal(env[name], value);
});

async function pipProxySettings(t, settings) {
  const out = await mkdtemp(join(tmpdir(), "connect-pip-"));
  t.after(() => rm(out, { recursive: true, force: true }));
  await stage(new URL("..", import.meta.url).pathname, out);
  const script = `
import json, runpy, sys
from unittest.mock import patch

sys.argv = sys.argv[1:]
with patch("venv.EnvBuilder.create"), patch("subprocess.run", side_effect=SystemExit) as run:
    try:
        runpy.run_path(sys.argv[0], run_name="__main__")
    except SystemExit:
        pass
    args, kwargs = run.call_args
    assert "pip" in args[0] and "install" in args[0]
    print(json.dumps({k: v for k, v in kwargs["env"].items() if k.lower() in ("https_proxy", "no_proxy")}))
`;
  const env = { PATH: process.env.PATH, ...settings };
  const result = execFileSync("python3", ["-I", "-c", script, join(out, "lib/connect-bootstrap.py"),
    join(out, "cache"), join(out, "connector/agentrun_connector"), join(out, "connector/requirements.txt")],
    { env, encoding: "utf8" });
  return JSON.parse(result);
}

test("connect-bootstrap passes lowercase proxy settings to pip on first use", async t => {
  const settings = { https_proxy: "http://127.0.0.1:8080", no_proxy: "direct.invalid" };
  assert.deepEqual(await pipProxySettings(t, settings), settings);
});

test("connect-bootstrap passes only uppercase proxy settings to pip when lowercase values are empty", async t => {
  const settings = { HTTPS_PROXY: "http://127.0.0.1:8080", NO_PROXY: "direct.invalid" };
  assert.deepEqual(await pipProxySettings(t, { ...settings, https_proxy: "", no_proxy: "" }), settings);
});
