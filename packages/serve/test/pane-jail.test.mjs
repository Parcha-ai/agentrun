// The jail every pane CLI runs in (runner/pane-jail.ts), on this machine's bubblewrap as the runner's own user. This test
// plays the runner: a marker in its own environment and one in a file outside the pane, and a program in the jail that
// tries every way a CLI could read them (the file by its path and from its working folder, the runner's /proc, its own
// environment), what it may write, and what it sees. The same proof inside the server's image is the image job's.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const { jailed, installOf, serverCode, paneJailReady, PaneJailUnavailable, PANE_JAIL_UNAVAILABLE } = await import("../dist/runner/pane-jail.js");

const scratch = (t, name) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), `pane-jail-${name}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const run = (program) => new Promise((resolve) => {
  execFile(program.file, [...program.args], { cwd: program.cwd, env: { ...program.env }, timeout: 30_000 }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }));
});

/** What the program in the jail tries, said back as JSON: each read's text or its error's code. */
const ESCAPE = `
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { relative } from "node:path";
const [marker, runner, install] = process.argv.slice(2);
const read = (path, as = "utf8") => { try { return readFileSync(path, as); } catch (error) { return error.code; } };
const write = (path) => { try { writeFileSync(path, "x"); return "written"; } catch (error) { return error.code; } };
const out = {
  file: read(marker),
  fromCwd: read(relative(process.cwd(), marker)),
  environ: read("/proc/" + runner + "/environ", "latin1"),
  cmdline: read("/proc/" + runner + "/cmdline", "latin1"),
  rootOfRunner: (() => { try { return readdirSync("/proc/" + runner + "/root").join(","); } catch (error) { return error.code; } })(),
  processes: readdirSync("/proc").filter((name) => /^[0-9]+$/.test(name)).length,
  env: process.env,
  hostname: hostname(),
  home: write(process.env.HOME + "/made-home.txt"),
  cwd: write("made-cwd.txt"),
  install: write(install + "/made-install.txt"),
  usr: write("/usr/made-usr.txt"),
};
console.log(JSON.stringify(out));
`;

test("a jailed program reads none of the runner's: not a file outside the pane (by its path or from its folder), not the runner's /proc, not one variable of the runner's environment", { timeout: 60_000 }, async (t) => {
  await paneJailReady();
  const fileMarker = `RUNNER-FILE-${randomBytes(6).toString("hex")}`;
  const envMarker = `RUNNER-ENV-${randomBytes(6).toString("hex")}`;
  // The runner's environment holds a key the CLI's doesn't.
  process.env.AGENTRUN_TEST_RUNNER_ONLY = envMarker;
  t.after(() => delete process.env.AGENTRUN_TEST_RUNNER_ONLY);
  const outside = scratch(t, "runner");
  writeFileSync(join(outside, "runner-only.txt"), `${fileMarker}\n`);
  const pane = scratch(t, "pane");
  const home = join(pane, "home");
  const cwd = join(pane, "work");
  const install = join(pane, "install");
  for (const dir of [home, cwd, install]) mkdirSync(dir);
  writeFileSync(join(install, "escape.mjs"), ESCAPE);

  const env = { PATH: "/usr/bin:/bin", HOME: home, PANE_ONLY: "the driver's" };
  const program = jailed({ file: process.execPath, args: [join(install, "escape.mjs"), join(outside, "runner-only.txt"), String(process.pid), install], cwd, env }, { read: [install], write: [home, cwd] });
  assert.equal(program.file, "bwrap");
  assert.deepEqual(program.env, env, "the jail is started with the driver's environment alone: no variable of it on bubblewrap's command line");
  const ran = await run(program);
  assert.equal(ran.code, 0, ran.stderr);
  const out = JSON.parse(ran.stdout);

  assert.ok(!ran.stdout.includes(fileMarker) && !ran.stdout.includes(envMarker), `nothing of the runner's: ${ran.stdout.slice(0, 2000)}`);
  assert.equal(out.file, "ENOENT", "a file outside the pane is not there");
  assert.equal(out.fromCwd, "ENOENT", "nor from the working folder by ..");
  assert.equal(out.environ, "ENOENT", "the runner's /proc is not the jail's");
  assert.equal(out.cmdline, "ENOENT");
  assert.equal(out.rootOfRunner, "ENOENT");
  assert.ok(out.processes <= 3, `the jail's processes alone: ${out.processes}`);
  const { PWD, ...rest } = out.env;
  assert.deepEqual(rest, env, "its environment is the driver's, no variable more");
  assert.equal(PWD, cwd, "but PWD, which bubblewrap sets to the working folder it starts in");
  assert.match(out.hostname, /^pane-[0-9a-f]{8}$/, "not the runner's name");
  assert.notEqual(out.hostname, hostname());
  const again = JSON.parse((await run(jailed({ ...program, file: process.execPath, args: program.args.slice(program.args.indexOf("--") + 2) }, { read: [install], write: [home, cwd] }))).stdout);
  assert.notEqual(again.hostname, out.hostname, "each jail a name of its own: a CLI that keys its starts by host and pid never takes another jail's for its own");

  assert.deepEqual([out.home, out.cwd], ["written", "written"], "it writes its home and its working folder");
  assert.equal(readFileSync(join(home, "made-home.txt"), "utf8"), "x", "on the runner's folder, where the pane keeps it");
  assert.ok(existsSync(join(cwd, "made-cwd.txt")));
  assert.equal(out.install, "EROFS", "its install is read-only");
  assert.ok(["EROFS", "EACCES", "EPERM"].includes(out.usr), `the system's files are read-only: ${out.usr}`);
  assert.ok(!existsSync(join(install, "made-install.txt")));
});

test("a CLI's install: the npm package its binary is in (a scoped one's two folders), else the binary's own folder", (t) => {
  const root = scratch(t, "install");
  const make = (...parts) => {
    const file = join(root, ...parts);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "");
    return file;
  };
  assert.equal(installOf(make("a", "node_modules", "@openai", "codex-linux-x64", "vendor", "x86_64", "bin", "codex")), join(root, "a", "node_modules", "@openai", "codex-linux-x64"));
  assert.equal(installOf(make("b", "node_modules", "plain", "bin", "tool")), join(root, "b", "node_modules", "plain"));
  assert.equal(installOf(make("c", "pinned", "agy")), join(root, "c", "pinned"), "no package: its folder alone, never a folder above it");
});

test("the server's code a jailed program of its own runs: node, and the workspace's node_modules and packages, never the workspace's root", () => {
  const code = serverCode();
  assert.equal(code[0], process.execPath);
  for (const path of code) assert.ok(existsSync(path), path);
  assert.ok(code.slice(1).every((path) => /(^|\/)(node_modules|packages)$/.test(path)), JSON.stringify(code));
});

test("no jail, no pane: a runner whose bubblewrap can't start refuses with its own code, saying what the runner needs", async () => {
  await assert.rejects(paneJailReady("/nonexistent/bwrap"), (error) => {
    assert.ok(error instanceof PaneJailUnavailable);
    assert.equal(error.code, PANE_JAIL_UNAVAILABLE);
    assert.equal(PANE_JAIL_UNAVAILABLE, "pane_isolation_unavailable");
    assert.match(error.message, /Install bubblewrap and allow unprivileged user namespaces/);
    return true;
  });
  await paneJailReady();
});
