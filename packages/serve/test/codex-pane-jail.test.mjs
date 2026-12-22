// EXPERIMENTAL (runner/pane-jail.ts): a pane's CLI starts under `agentrun-jail pane` where the jail holds (tier A or
// B), given its install to read, its folders to write, its ports to connect to and its environment by name alone; where
// it doesn't, without it, with the same environment. The real jail runs here when AGENTRUN_PANE_JAIL names it (CI's
// pane-jail job builds it on a kernel with Landlock's signal scope, Linux 6.12, and sets AGENTRUN_JAIL_TIER_B=required):
// there it must hold; elsewhere a host with neither tier skips, saying so.
import assert from "node:assert/strict";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { holdNetwork, inJail, installOf, jailRefusal, JAIL_REFUSED, paneIsolation, paneIsolationLine, paneJailArgs, paneNetwork, portOf, spawnPane, spawnPaneJailed } from "../dist/runner/pane-jail.js";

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

test("a pane without an installed jail still runs under its assigned account, while a broken jail or helper fails", async (t) => {
  const cwd = scratch(t, "pane-account");
  const helper = join(cwd, "runas");
  const jail = join(cwd, "jail");
  writeFileSync(helper, '#!/bin/sh\nshift 3\nexec "$@"\n', { mode: 0o755 });
  const account = { helper, slot: 7, uid: 1008, kill: async () => {} };
  const cli = { account, program: "/bin/true", args: [], cwd, env: {}, read: [], write: [], connect: [] };
  const isolation = await holdNetwork(await paneIsolation(jail, cli), jail, cli);
  assert.equal(isolation.tier, "none");
  assert.equal(isolation.network.held, false);
  assert.match(isolation.network.why, /no jail at .*\(ENOENT\)/);
  const child = spawnPane(cli, isolation, jail);
  assert.deepEqual(await once(child, "close"), [0, null]);
  assert.deepEqual(child.spawnargs, [helper, "run", "7", "--", "/bin/true"]);

  // A jail that predates terminal sessions accepts the account alone.
  writeFileSync(jail, `#!/bin/sh
if [ "$2" = "--terminal-session" ]; then echo "unknown terminal option" >&2; exit 1; fi
echo "agentrun-jail: pane: tier A: a uid of its own (1008)" >&2
`, { mode: 0o755 });
  assert.deepEqual(await paneIsolation(jail, cli), { tier: "A", uid: 1008 });
  await assert.rejects(paneIsolation(jail, { ...cli, terminalSession: "term-1" }), /unknown terminal option/);

  writeFileSync(jail, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  await assert.rejects(paneIsolation(jail, cli), /failed its probe.*exit 1/);
  await assert.rejects(paneNetwork(jail, cli), /failed its probe.*exit 1/);
  rmSync(helper);
  await assert.rejects(paneIsolation(jail, cli), /failed its probe.*ENOENT/);
});

test("a dedicated pane keeps the account named at startup for the program it spawns", async (t) => {
  const cwd = scratch(t, "pane-account");
  const jail = join(cwd, "jail");
  const cli = { program: "/bin/true", args: [], cwd, env: {}, read: [], write: [], connect: [] };
  for (const tier of ["A", "A+B"]) {
    writeFileSync(jail, `#!/bin/sh
echo "agentrun-jail: pane: tier ${tier}: a uid of its own (4242); Landlock ABI 7" >&2
printf '%9000s' ' ' >&2
`, { mode: 0o755 });
    const isolation = await paneIsolation(jail, cli);
    assert.deepEqual(isolation, { tier, uid: 4242 });
    const child = spawnPane(cli, isolation, jail);
    child.stderr.resume();
    assert.deepEqual(await once(child, "close"), [0, null]);
    assert.deepEqual(child.spawnargs.slice(1, 6), ["pane", "--parent", String(process.pid), "--pane-uid", "4242"]);
  }
  for (const account of ["", "0", "1.5", "4294967295"]) {
    writeFileSync(jail, `#!/bin/sh\necho "agentrun-jail: pane: tier A: a uid of its own (${account})" >&2\n`);
    await assert.rejects(paneIsolation(jail, cli), /dedicated uid/);
  }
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
  const codex = join(root, "cache", "0.179.0", "package", "vendor", "x86_64-unknown-linux-musl", "bin");
  const scoped = join(root, "lib", "node_modules", "@scope", "cli", "dist");
  const plain = join(root, "srv", "vendor", "bin");
  for (const dir of [codex, scoped, plain]) mkdirSync(dir, { recursive: true });
  for (const file of [join(codex, "codex"), join(scoped, "cli.js"), join(plain, "tool")]) writeFileSync(file, "");
  symlinkSync(join(codex, "codex"), join(root, "codex-link"));
  assert.equal(installOf(join(codex, "codex")), join(root, "cache", "0.179.0", "package"));
  assert.equal(installOf(join(root, "codex-link")), join(root, "cache", "0.179.0", "package"), "a link is read at its target");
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

// A CLI that runs without the jail runs in the network-only jail where that holds (holdNetwork): its network held, its
// line saying so, a CLI that listens too (the jail makes its listening sockets); open, with why, where the host can't
// give it, a host that can't make a listener nothing connects to among them.
// Any other failure of the network-only jail's probe fails the pane, as the jail's own does.
test("a CLI without the jail: its network held where the network-only jail holds, open with why where it can't, and any other failure fails the pane", { timeout: 60_000 }, async (t) => {
  const root = scratch(t, "pane-network");
  const program = join(root, "cli");
  writeFileSync(program, "#!/bin/sh\necho 1.0\n");
  chmodSync(program, 0o755);
  const probe = { program, args: ["--version"], cwd: root, read: [root] };
  const script = (name, body) => {
    const path = join(root, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return path;
  };
  // A host with neither tier where the network-only jail holds: the jail refuses its tiers, the stand-in runs that one.
  const hostCant = script("host-cant", `if [ "$2" = "--network-only" ]; then exec ${JSON.stringify(process.execPath)} ${JSON.stringify(STAND_IN_JAIL)} "$@"; fi\nexec ${JSON.stringify(REFUSING_JAIL)} "$@"`);
  const none = await paneIsolation(hostCant, probe);
  assert.equal(none.tier, "none");
  const held = await holdNetwork(none, hostCant, probe);
  assert.deepEqual(held.network, { held: true });
  assert.ok(inJail(held), "started as the network-only jail's child");
  assert.match(paneIsolationLine(held), /^pane_isolation: none \(gate: a pane's CLI must signal its own processes and no other.*nothing ran; network: TCP to its own ports on loopback alone\)$/);

  const open = await holdNetwork(await paneIsolation(REFUSING_JAIL, probe), REFUSING_JAIL, probe);
  assert.equal(open.network.held, false);
  assert.ok(!inJail(open));
  assert.match(paneIsolationLine(open), /; network: open: gate: a network-only pane's network can't be held here: the sockets' listener: EBUSY.*nothing ran\)$/);
  const missing = await holdNetwork(await paneIsolation(join(root, "no-jail"), probe), join(root, "no-jail"), probe);
  assert.match(missing.network.why, /^no jail at .*no-jail \(ENOENT\)$/);
  // A CLI that listens: probed with its listening sockets (--listen), held where the jail makes them; open, in the
  // jail's words, where the host can't make a listener nothing connects to (no TCP-MD5 in its kernel).
  const listens = await holdNetwork(none, hostCant, { ...probe, listens: 2 });
  assert.deepEqual(listens.network, { held: true });
  assert.deepEqual(JSON.parse(readFileSync(join(root, "jail-args.json"), "utf8")).listens, 2, "the probe asked for its listeners");
  const noMD5 = script("no-md5", `if [ "$2" = "--network-only" ]; then echo "agentrun-jail: gate: a network-only pane's network can't be held here: a listener no peer connects to: TCP_MD5SIG_EXT: ENOPROTOOPT: protocol not available; nothing ran" >&2; exit 126; fi\nexec ${JSON.stringify(REFUSING_JAIL)} "$@"`);
  const open5 = await holdNetwork(await paneIsolation(noMD5, { ...probe, listens: 2 }), noMD5, { ...probe, listens: 2 });
  assert.ok(!inJail(open5));
  assert.match(paneIsolationLine(open5), /; network: open: gate: a network-only pane's network can't be held here: a listener no peer connects to: TCP_MD5SIG_EXT: ENOPROTOOPT.*nothing ran\)$/);
  // Only a listening CLI can meet these host or helper limits. Keep the same listener count
  // when checking whether the network-only jail works on that host.
  const listening = { ...probe, listens: 2 };
  for (const [name, reason] of [
    ["previous-helper", "--listen needs --network-only: a pane at a tier takes no listening socket"],
    ["no-listener", "gate: listening sockets require loopback confinement: the sockets' listener: EBUSY: device or resource busy"],
    ["no-md5-tier", "gate: a listener no peer connects to: TCP_MD5SIG_EXT: ENOPROTOOPT: protocol not available"],
  ]) {
    const file = script(name, `if [ "$2" = "--network-only" ]; then exec ${JSON.stringify(process.execPath)} ${JSON.stringify(STAND_IN_JAIL)} "$@"; fi\necho "agentrun-jail: ${reason}; nothing ran" >&2; exit 126`);
    const fallback = await holdNetwork(await paneIsolation(file, listening), file, listening);
    assert.deepEqual(fallback, { tier: "none", why: `${reason}; nothing ran`, network: { held: true } });
    assert.equal(JSON.parse(readFileSync(join(root, "jail-args.json"), "utf8")).listens, 2);
    await assert.rejects(paneIsolation(file, probe), /failed its probe/);
  }
  for (const [name, message] of [
    ["listener-failed", "listeners: bind failed"],
    ["no-memory", "gate: listening sockets require loopback confinement: the sockets' listener: ENOMEM: cannot allocate memory"],
    ["after-tier", "pane: tier B: ready\nagentrun-jail: gate: a listener no peer connects to: TCP_MD5SIG_EXT: ENOPROTOOPT: protocol not available"],
  ]) {
    const failed = script(name, `echo "agentrun-jail: ${message}; nothing ran" >&2; exit 126`);
    await assert.rejects(paneIsolation(failed, listening), /failed its probe/);
  }
  // A CLI in the jail at a tier is never asked about its network.
  assert.deepEqual(await holdNetwork({ tier: "B" }, script("never-run-b", "exit 99"), probe), { tier: "B" });

  for (const [name, body, words] of [
    ["crashes", `if [ "$2" = "--network-only" ]; then kill -SEGV $$; fi\nexec ${JSON.stringify(REFUSING_JAIL)} "$@"`, /network-only jail .* failed its probe, so the pane doesn't run: its probe ended with SIGSEGV/],
    ["other-refusal", `if [ "$2" = "--network-only" ]; then echo "agentrun-jail: layer: something broke; nothing ran" >&2; exit 126; fi\nexec ${JSON.stringify(REFUSING_JAIL)} "$@"`, /failed its probe, so the pane doesn't run: layer: something broke; nothing ran/],
    ["silent", `if [ "$2" = "--network-only" ]; then exit 0; fi\nexec ${JSON.stringify(REFUSING_JAIL)} "$@"`, /never said its network is held/],
  ]) {
    const jail = script(name, body);
    await assert.rejects(holdNetwork(await paneIsolation(jail, probe), jail, probe), words, name);
  }
});

test("the network-only jail's arguments: --network-only, no read or write, its ports and every environment name by name alone", () => {
  const args = paneJailArgs({ program: "/opt/claude/bin/claude", args: ["--x"], cwd: "/w", env: { PATH: "/usr/bin", SECRET_KEY: "s3cr3t-value" }, read: ["/opt/claude"], write: ["/w"], connect: [41000, 41000, 41001] }, 4242, true);
  assert.deepEqual(args, ["pane", "--network-only", "--parent", "4242", "--connect", "41000", "--connect", "41001", "--keep-env", "PATH", "--keep-env", "SECRET_KEY", "--", "/opt/claude/bin/claude", "--x"]);
  assert.ok(!args.join(" ").includes("s3cr3t-value"));
  // A CLI that listens: the jail makes its listening sockets in both modes.
  const listening = { program: "/opt/agy/agy", args: [], cwd: "/w", env: {}, read: ["/opt/agy"], write: ["/w"], connect: [41000], listens: 2 };
  assert.deepEqual(paneJailArgs(listening, 4242, true).slice(0, 6), ["pane", "--network-only", "--parent", "4242", "--listen", "2"]);
  assert.deepEqual(paneJailArgs(listening, 4242, false).slice(0, 5), ["pane", "--parent", "4242", "--listen", "2"]);
});

test("a CLI whose network is held starts in the network-only jail, with its ports and its environment by name alone", { timeout: 30_000 }, async (t) => {
  const work = scratch(t, "pane-network-spawn");
  const standIn = join(work, "jail");
  writeFileSync(standIn, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(STAND_IN_JAIL)} "$@"\n`, { mode: 0o755 });
  const cli = spawnPane({ program: "/bin/true", args: [], cwd: work, env: { PATH: "/usr/bin:/bin" }, read: ["/usr"], write: [work], connect: [41000] }, { tier: "none", why: "a stand-in's", network: { held: true } }, standIn);
  const [code] = await once(cli, "exit");
  assert.equal(code, 0);
  const given = JSON.parse(readFileSync(join(work, "jail-args.json"), "utf8"));
  assert.equal(given.networkOnly, true);
  assert.deepEqual([given.read, given.write, given.connect, given.keepEnv], [[], [], [41000], ["PATH"]]);
});

// What a CLI's connects reach, from inside it: a node program that connects to each target and prints each answer.
const reachScript = `const net = require("node:net");
const targets = JSON.parse(process.argv[1]);
Promise.all(targets.map(([host, port]) => new Promise((resolve) => {
  const s = net.connect({ host, port });
  const done = (answer) => { s.destroy(); resolve(answer); };
  s.once("connect", () => done("connected"));
  s.once("error", (e) => done(e.code));
  s.setTimeout(1500, () => done("ETIMEDOUT"));
}))).then((answers) => console.log(JSON.stringify(answers)));`;

const listen = async (t) => {
  const { createServer } = await import("node:net");
  const server = createServer((s) => s.end());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return server.address().port;
};

const reach = async (cli) => {
  let out = "";
  let err = "";
  cli.stdout.on("data", (d) => (out += d));
  cli.stderr.on("data", (d) => (err += d));
  const [code] = await once(cli, "exit");
  assert.equal(code, 0, err);
  return { answers: JSON.parse(out.trim().split("\n").at(-1)), said: err };
};

// The real network-only jail: a bare CLI (pane_isolation none) reaches every address the runner does; held, it reaches
// its own port on loopback and nothing else, the metadata service and another runner port included. Wherever the real
// jail is built (AGENTRUN_PANE_JAIL) and the host gives it its listener.
test("the real network-only jail: a CLI without the jail reaches its own port alone, where without the hold it reaches them all", { timeout: 60_000, skip: !JAIL && "AGENTRUN_PANE_JAIL names no built jail (CI's pane-jail job builds one)" }, async (t) => {
  const work = scratch(t, "pane-network-real");
  const probe = { program: process.execPath, args: ["--version"], cwd: work, env: { PATH: "/usr/bin:/bin" }, read: [] };
  const network = await paneNetwork(JAIL, probe);
  if (!network.held && !REQUIRED) return t.skip(`this host can't hold a network-only pane: ${network.why.slice(0, 300)}`);
  assert.deepEqual(network, { held: true });
  const [own, other] = [await listen(t), await listen(t)];
  const targets = [["127.0.0.1", own], ["127.0.0.1", other], ["169.254.169.254", 80]];
  const cli = (isolation) => spawnPane({ program: process.execPath, args: ["-e", reachScript, JSON.stringify(targets)], cwd: work, env: {}, read: [], write: [], connect: [own] }, isolation, JAIL);
  // Without the hold, as a pane without the jail ran before: the other runner port answers.
  const bare = await reach(cli({ tier: "none", why: "a host with neither tier" }));
  assert.deepEqual(bare.answers.slice(0, 2), ["connected", "connected"]);
  const held = await reach(cli({ tier: "none", why: "a host with neither tier", network: { held: true } }));
  assert.deepEqual(held.answers, ["connected", "EACCES", "EACCES"], held.said);

  // A CLI that listens (--listen 2): its two listens are the jail's listeners, each port read back, and nothing outside
  // the pane can connect to them while it runs.
  if (!(await paneNetwork(JAIL, { ...probe, listens: 2 })).held) return t.diagnostic("this host can't make a listener no peer connects to");
  const listener = `const net = require("node:net"); const ports = [];
for (let i = 0; i < 2; i++) { const s = net.createServer(); s.on("error", (e) => { console.log(JSON.stringify(e.code)); process.exit(1); }); s.listen(0, "127.0.0.1", () => { ports.push(s.address().port); if (ports.length === 2) console.log(JSON.stringify(ports)); }); }
process.stdin.on("data", () => process.exit(0));`;
  const listening = spawnPane({ program: process.execPath, args: ["-e", listener], cwd: work, env: {}, read: [], write: [], connect: [own], listens: 2 }, { tier: "none", why: "a host with neither tier", network: { held: true } }, JAIL);
  let printed = "";
  listening.stdout.on("data", (d) => (printed += d));
  let said = "";
  listening.stderr.on("data", (d) => (said += d));
  t.after(() => listening.kill("SIGKILL"));
  for (const end = Date.now() + 15_000; !printed.includes("\n"); await new Promise((resolve) => setTimeout(resolve, 20))) {
    if (Date.now() > end) assert.fail(`it never listened: ${printed} ${said}`);
  }
  const ports = JSON.parse(printed.trim());
  assert.ok(Array.isArray(ports) && ports.length === 2 && ports.every((port) => port > 0), `${printed} ${said}`);
  const { createConnection } = await import("node:net");
  for (const port of ports) {
    const answer = await new Promise((resolve) => {
      const s = createConnection({ host: "127.0.0.1", port });
      const done = (a) => (s.destroy(), resolve(a));
      s.once("connect", () => done("connected"));
      s.once("error", (e) => done(e.code));
      s.setTimeout(1000, () => done("ETIMEDOUT"));
    });
    assert.equal(answer, "ETIMEDOUT", `a connect from outside to its listener on ${port}`);
  }
  assert.match(said, /listening: 2 sockets the jail made, on loopback, which no peer can connect to/);
  listening.stdin.end("done\n");
  assert.deepEqual(await once(listening, "exit"), [0, null]);
});

// On a host like one that can't give the jail (Linux below 6.12, no uid of the pane's own), the pane's own probes: the
// jail refuses its tiers for the host, and the network-only jail holds the CLI's network.
test("the real jail on a host with neither tier: pane_isolation none, its network held", { timeout: 60_000, skip: !JAIL && "AGENTRUN_PANE_JAIL names no built jail (CI's pane-jail job builds one)" }, async (t) => {
  const work = scratch(t, "pane-network-host");
  const probe = { program: "/usr/bin/true", args: [], cwd: work, env: { PATH: "/usr/bin:/bin" }, read: ["/usr"] };
  const isolation = await paneIsolation(JAIL, probe);
  if (isolation.tier !== "none") return t.skip(`the jail holds here at tier ${isolation.tier}: the forced test above covers the network-only jail`);
  const held = await holdNetwork(isolation, JAIL, probe);
  if (!held.network.held) return t.skip(`this host can't hold a network-only pane either: ${held.network.why.slice(0, 300)}`);
  assert.match(paneIsolationLine(held), /^pane_isolation: none \(gate: .*; network: TCP to its own ports on loopback alone\)$/);
});
