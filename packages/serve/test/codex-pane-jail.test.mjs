// EXPERIMENTAL (runner/pane-jail.ts): a pane's CLI starts under `agentrun-jail pane` where the jail holds (tier A or
// B), given its install to read, its folders to write, its ports to connect to and its environment by name alone; where
// it doesn't, without it, with the same environment. The real jail runs here when AGENTRUN_PANE_JAIL names it (CI's
// pane-jail job builds it on a kernel with Landlock's signal scope, Linux 6.12, and sets AGENTRUN_JAIL_TIER_B=required):
// there it must hold; elsewhere a host with neither tier skips, saying so.
import assert from "node:assert/strict";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { installOf, jailRefusal, JAIL_REFUSED, paneIsolation, paneIsolationLine, paneJailArgs, portOf, spawnPane, spawnPaneJailed } from "../dist/runner/pane-jail.js";

const STAND_IN_JAIL = fileURLToPath(new URL("./fixtures/fake-pane-jail.mjs", import.meta.url));
const REFUSING_JAIL = fileURLToPath(new URL("./fixtures/refusing-pane-jail.sh", import.meta.url));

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

test("a port below 1024 (the metadata service, the web) is refused before the jail starts", () => {
  for (const port of [80, 443, 1023, 0, 70_000]) {
    assert.throws(() => paneJailArgs({ program: "/p", args: [], cwd: "/", env: {}, read: [], write: [], connect: [port] }), /connects only to ports 1024 and above/);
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

test("the jail's refusal, in its own words; any other end is none", () => {
  const said = "agentrun-jail: pane: tier none\nagentrun-jail: gate: a pane's CLI must signal its own processes and no other; nothing ran\n";
  assert.equal(jailRefusal(JAIL_REFUSED, said), "gate: a pane's CLI must signal its own processes and no other; nothing ran");
  assert.equal(jailRefusal(1, said), undefined, "another status");
  assert.equal(jailRefusal(JAIL_REFUSED, "codex: some error of its own\n"), undefined, "126 without the jail's words: the CLI's own");
  assert.equal(jailRefusal(JAIL_REFUSED, "agentrun-jail: pane: tier B\n"), undefined, "the jail's words, but no refusal");
});

test("the pane's isolation, from the jail's own words: its tier where it holds, none with why where it refuses or is missing; never a refusal of the pane", async (t) => {
  const root = scratch(t, "pane-probe");
  const program = join(root, "cli");
  writeFileSync(program, "#!/bin/sh\necho 1.0\n");
  chmodSync(program, 0o755);
  const probe = { program, args: ["--version"], cwd: root, read: [root] };
  const standIn = join(root, "jail");
  writeFileSync(standIn, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(STAND_IN_JAIL)} "$@"\n`, { mode: 0o755 });
  assert.deepEqual(await paneIsolation(standIn, probe), { tier: "B" });
  const refused = await paneIsolation(REFUSING_JAIL, probe);
  assert.equal(refused.tier, "none");
  assert.match(paneIsolationLine(refused), /^pane_isolation: none \(gate: a pane's CLI must signal its own processes and no other.*nothing ran\)$/);
  const missing = await paneIsolation(join(root, "no-jail"), probe);
  assert.equal(missing.tier, "none");
  assert.match(missing.why, /^no jail at .*no-jail \(ENOENT\)$/);
});

test("the pane runs without the jail only for what the host can't give; any other failure of the jail fails the pane", { timeout: 60_000 }, async (t) => {
  const root = scratch(t, "pane-probe-facts");
  const program = join(root, "cli");
  writeFileSync(program, "#!/bin/sh\necho 1.0\n");
  chmodSync(program, 0o755);
  const probe = { program, args: ["--version"], cwd: root, read: [root] };
  const jail = (name, body) => {
    const file = join(root, name);
    writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return file;
  };
  const refusing = (words) => jail(`j-${Math.random().toString(36).slice(2)}`, `echo ${JSON.stringify(`agentrun-jail: ${words}; nothing ran`)} >&2; exit 126`);
  // The host's facts: no Landlock, Landlock below ABI 4, neither tier's signal confinement, a server running as root.
  for (const words of [
    "gate: Landlock is not available here: function not implemented",
    "gate: a pane's network is held by Landlock's TCP rules, which need ABI 4 (Linux 6.7); this kernel's Landlock is ABI 3",
    "gate: a pane's CLI must signal its own processes and no other: that needs a uid of its own (agentrun-runas) or Landlock ABI 6 (Linux 6.12), and here it runs as uids [1000 1000 1000] beside its caller's [1000 1000 1000] on Landlock ABI 4",
    "user: uid 0: a pane never runs as root",
  ]) {
    const isolation = await paneIsolation(refusing(words), probe);
    assert.equal(isolation.tier, "none", words);
    assert.equal(isolation.why, `${words}; nothing ran`);
  }
  // Anything else: a layer that failed on a host that has the tiers, the gate's other refusals (a slot's uid not the
  // pane's alone), a jail that can't be run, a crash, no answer.
  for (const [what, file] of [
    ["a layer's failure", refusing("files: landlock_add_rule /opt: permission denied")],
    ["the gate's uid that isn't the pane's alone", refusing("gate: uid 1001 is not the pane's alone: pids [42] run as it (one pane per slot, nothing else in it, the slot reaped after)")],
    ["a jail that can't be run", (() => { const f = jail("not-executable", "exit 0"); chmodSync(f, 0o644); return f; })()],
    ["a crash", jail("crash", "kill -SEGV $$")],
    ["no tier said", jail("silent", "exit 0")],
    // Its tier is said at its gate, before the probe runs: a probe that fails after it is no answer.
    ["a tier said, then a failed probe", jail("said-failed", `echo "agentrun-jail: gate: tier B: then failed" >&2; exit 1`)],
    ["a tier said, then a crash", jail("said-crash", `echo "agentrun-jail: gate: tier B: then a crash" >&2; kill -SEGV $$`)],
  ]) {
    await assert.rejects(paneIsolation(file, probe), /pane's jail/, what);
  }
  // The stand-in jail (its tier said at its gate) holding, and the CLI asked its version failing inside it.
  const failing = join(root, "failing-cli");
  writeFileSync(failing, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const standIn = join(root, "stand-in");
  writeFileSync(standIn, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(STAND_IN_JAIL)} "$@"\n`, { mode: 0o755 });
  await assert.rejects(paneIsolation(standIn, { ...probe, program: failing }), /pane's jail.*exit 1/, "a probe that fails under the jail");
});

test("with no jail (pane_isolation: none) the CLI's environment is still the driver's names alone, never a runner variable", { timeout: 30_000 }, async (t) => {
  const work = scratch(t, "pane-bare-env");
  process.env.AGENTRUN_RUNNER_ONLY_MARK = "runner-only-value";
  t.after(() => delete process.env.AGENTRUN_RUNNER_ONLY_MARK);
  const cli = spawnPane({ program: "/usr/bin/env", args: [], cwd: work, env: { PATH: "/usr/bin:/bin", KEPT_ONE: "kept-value" }, read: ["/usr"], write: [work], connect: [] }, { tier: "none", why: "a test" }, "/nowhere/agentrun-jail");
  let out = "";
  cli.stdout.on("data", (d) => (out += d));
  const [code] = await once(cli, "close");
  assert.equal(code, 0);
  assert.deepEqual(out.split("\n").filter(Boolean).map((line) => line.split("=")[0]).sort(), ["KEPT_ONE", "PATH"], out);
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
  if (refused && !REQUIRED) return t.skip(`this host has neither tier: ${refused.slice(0, 300)}`);
  assert.equal(code, 0, `the jail ran env: ${err}`);
  assert.match(err, /pane: tier (B|A|A\+B)/, err);
  const names = out.split("\n").filter(Boolean).map((line) => line.split("=")[0]).sort();
  assert.deepEqual(names, ["KEPT_ONE", "PATH"], out);
  assert.ok(out.includes("KEPT_ONE=kept-value"));
  assert.ok(!out.includes("runner-only-value") && !out.includes("AGENTRUN_RUNNER_ONLY_MARK"));
});

test("the real jail's probe: the tier it holds on (CI: B, required), or none with its words", { timeout: 30_000, skip: !JAIL && "AGENTRUN_PANE_JAIL names no built jail (CI's pane-jail job builds one)" }, async (t) => {
  const isolation = await paneIsolation(JAIL, { program: "/usr/bin/true", args: [], cwd: scratch(t, "pane-real-probe"), env: { PATH: "/usr/bin:/bin" }, read: ["/usr"] });
  if (isolation.tier === "none" && !REQUIRED) return t.skip(`this host has neither tier: ${isolation.why.slice(0, 300)}`);
  assert.match(isolation.tier, REQUIRED ? /^(B|A\+B)$/ : /^(A|B|A\+B)$/, paneIsolationLine(isolation));
});
