// EXPERIMENTAL (runner/pane-jail.ts): a pane's CLI starts under `agentrun-jail pane`, given its install to read, its
// folders to write, its ports to connect to and its environment by name alone. The real jail runs here when
// AGENTRUN_PANE_JAIL names it (CI's pane-jail job builds it on a kernel with Landlock's signal scope, Linux 6.12, and sets
// AGENTRUN_JAIL_TIER_B=required): there a refusal fails; elsewhere a host with neither tier skips, saying so.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { installOf, jailMissing, jailRefusal, JAIL_REFUSED, PANE_ISOLATION_UNAVAILABLE, PaneIsolationUnavailable, paneJailArgs, portOf, spawnPaneJailed } from "../dist/runner/pane-jail.js";

const JAIL = process.env.AGENTRUN_PANE_JAIL;
const REQUIRED = process.env.AGENTRUN_JAIL_TIER_B === "required";

const scratch = (t, name) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `${name}-`)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test("the jail's arguments: --parent the caller, each read, write and port once, every environment name by name alone, then the program", () => {
  const args = paneJailArgs({ program: "/opt/codex/bin/codex", args: ["app-server", "--listen", "stdio://"], cwd: "/w", env: { PATH: "/usr/bin", SECRET_KEY: "s3cr3t-value" }, read: ["/opt/codex", "/opt/codex"], write: ["/h", "/w", "/h"], connect: [41000, 41001, 41000] }, 4242);
  assert.deepEqual(args, ["pane", "--parent", "4242", "--read", "/opt/codex", "--write", "/h", "--write", "/w", "--connect", "41000", "--connect", "41001", "--keep-env", "PATH", "--keep-env", "SECRET_KEY", "--", "/opt/codex/bin/codex", "app-server", "--listen", "stdio://"]);
  assert.ok(!args.join(" ").includes("s3cr3t-value"), "no environment value on the jail's command line, which /proc shows");
  assert.equal(paneJailArgs({ program: "/p", args: [], cwd: "/", env: {}, read: [], write: [], connect: [] })[2], String(process.pid), "the caller is this process by default");
});

test("a port below 1024 (the metadata service, the web) is refused before the jail starts, with the pane's code", () => {
  for (const port of [80, 443, 1023, 0, 70_000]) {
    assert.throws(() => paneJailArgs({ program: "/p", args: [], cwd: "/", env: {}, read: [], write: [], connect: [port] }), (error) => error instanceof PaneIsolationUnavailable && error.code === PANE_ISOLATION_UNAVAILABLE && error.message.startsWith(`${PANE_ISOLATION_UNAVAILABLE}: `));
  }
  assert.equal(portOf("http://127.0.0.1:41234/v1"), 41234);
  assert.equal(portOf("http://127.0.0.1/mcp"), 80);
});

test("a CLI's install: a vendored binary's npm package (Codex's), a package under node_modules, else its own folder", (t) => {
  const root = scratch(t, "pane-install");
  const codex = join(root, "cache", "0.172.0", "package", "vendor", "x86_64-unknown-linux-musl", "bin");
  const scoped = join(root, "lib", "node_modules", "@scope", "cli", "dist");
  const plain = join(root, "srv", "vendor", "bin");
  for (const dir of [codex, scoped, plain]) mkdirSync(dir, { recursive: true });
  for (const file of [join(codex, "codex"), join(scoped, "cli.js"), join(plain, "tool")]) writeFileSync(file, "");
  symlinkSync(join(codex, "codex"), join(root, "codex-link"));
  assert.equal(installOf(join(codex, "codex")), join(root, "cache", "0.172.0", "package"));
  assert.equal(installOf(join(root, "codex-link")), join(root, "cache", "0.172.0", "package"), "a link is read at its target");
  assert.equal(installOf(join(scoped, "cli.js")), join(root, "lib", "node_modules", "@scope", "cli"));
  assert.equal(installOf(join(plain, "tool")), plain, "a folder named vendor above no target triple grants nothing above the binary");
});

test("the jail's refusal is the pane's error, in the jail's words; any other end is not", () => {
  const said = "agentrun-jail: pane: tier none\nagentrun-jail: gate: a pane's CLI must signal its own processes and no other; nothing ran\n";
  const refused = jailRefusal(JAIL_REFUSED, said);
  assert.ok(refused instanceof PaneIsolationUnavailable);
  assert.match(refused.message, /^pane_isolation_unavailable: .*gate: a pane's CLI must signal its own processes and no other; nothing ran\. It needs/);
  assert.equal(jailRefusal(1, said), undefined, "another status");
  assert.equal(jailRefusal(JAIL_REFUSED, "codex: some error of its own\n"), undefined, "126 without the jail's words: the CLI's own");
  assert.equal(jailRefusal(JAIL_REFUSED, "agentrun-jail: pane: tier B\n"), undefined, "the jail's words, but no refusal");
  assert.ok(jailMissing(Object.assign(new Error("spawn"), { code: "ENOENT" }), "/usr/local/bin/agentrun-jail") instanceof PaneIsolationUnavailable);
  assert.equal(jailMissing(Object.assign(new Error("spawn"), { code: "EMFILE" }), "/x"), undefined);
});

test("the real jail: its CLI's environment is the kept names alone, never a runner variable", { timeout: 30_000, skip: !JAIL && "AGENTRUN_PANE_JAIL names no built jail (CI's pane-jail job builds one)" }, async (t) => {
  const work = scratch(t, "pane-env");
  process.env.AGENTRUN_RUNNER_ONLY_MARK = "runner-only-value";
  t.after(() => delete process.env.AGENTRUN_RUNNER_ONLY_MARK);
  const cli = spawnPaneJailed({ program: "/usr/bin/env", args: [], cwd: work, env: { PATH: "/usr/bin:/bin", KEPT_ONE: "kept-value" }, read: ["/usr"], write: [work], connect: [] }, JAIL);
  let out = "";
  let err = "";
  cli.stdout.on("data", (d) => (out += d));
  cli.stderr.on("data", (d) => (err += d));
  const [code] = await once(cli, "close");
  const refused = jailRefusal(code, err);
  if (refused && !REQUIRED) return t.skip(`this host has neither tier: ${refused.message.slice(0, 300)}`);
  assert.equal(code, 0, `the jail ran env: ${err}`);
  assert.match(err, /pane: tier (B|A|A\+B)/, err);
  const names = out.split("\n").filter(Boolean).map((line) => line.split("=")[0]).sort();
  assert.deepEqual(names, ["KEPT_ONE", "PATH"], out);
  assert.ok(out.includes("KEPT_ONE=kept-value"));
  assert.ok(!out.includes("runner-only-value") && !out.includes("AGENTRUN_RUNNER_ONLY_MARK"));
});
