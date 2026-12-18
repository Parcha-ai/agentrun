// EXPERIMENTAL (runner/pty-pane.ts): where a PTY pane's CLI runs. In the pane's jail where it holds, its terminal made
// outside it and every environment name kept by name; a CLI that reads its own /proc (Claude Code: Bun, glibc's stack
// bounds) only under tier A, a uid of the pane's own, since /proc under tier B alone would give it the server's
// environment; without the jail, the program as its setup gave it. Either way, its environment is its setup's names and
// the terminal's, never the runner's.
import assert from "node:assert/strict";
import { test } from "node:test";
import { JAIL_HEAD_BYTES, JAIL_HEAD_LINES, jailHead, ptyIsolation, ptyProgramIn, ptyReach } from "../dist/runner/pty-pane.js";

/** A value no command line may show: the stand-in of the proxy's key. */
const SECRET_MARK = "kept-by-name-only";
const program = { file: "/opt/claude/claude", args: ["--model", "m"], cwd: "/w", env: { PATH: "/usr/bin", ANTHROPIC_AUTH_TOKEN: SECRET_MARK } };
const jailed = { probe: "/opt/claude/claude", path: "/usr/bin", read: ["/opt/claude", "/usr/lib"], write: ["/h", "/w"], connect: [41003] };
const own = { write: ["/private"], connect: [41000, 41001, 41002] };

test("a CLI that reads /proc runs in the jail only under tier A; under tier B alone, without it, saying why", () => {
  const proc = { proc: "Claude Code reads its own /proc/self at its start" };
  assert.deepEqual(ptyIsolation({ tier: "A", uid: 4242 }, proc), { tier: "A", uid: 4242 });
  assert.deepEqual(ptyIsolation({ tier: "A+B", uid: 4242 }, proc), { tier: "A+B", uid: 4242 });
  const none = ptyIsolation({ tier: "B" }, proc);
  assert.equal(none.tier, "none");
  assert.match(none.why, /^Claude Code reads its own \/proc\/self at its start, and a pane reads \/proc only with a uid of its own \(tier A\); this host gives tier B alone$/);
  assert.deepEqual(ptyIsolation({ tier: "B" }, {}), { tier: "B" }, "a CLI that reads no /proc keeps tier B");
  const host = { tier: "none", why: "gate: no Landlock" };
  assert.deepEqual(ptyIsolation(host, proc), host, "the host's own none stands");
});

test("its reach: its reads, /proc only under tier A, its writes and the private folder, the session's ports and its own", () => {
  const withProc = { ...jailed, proc: "reads /proc" };
  assert.deepEqual(ptyReach(withProc, { tier: "A", uid: 4242 }, own), { read: ["/opt/claude", "/usr/lib", "/proc"], write: ["/h", "/w", "/private"], connect: [41000, 41001, 41002, 41003] });
  assert.ok(!ptyReach(withProc, { tier: "B" }, own).read.includes("/proc"), "never /proc under tier B");
  assert.ok(!ptyReach(withProc, { tier: "none", why: "x" }, own).read.includes("/proc"));
  assert.ok(!ptyReach(jailed, { tier: "A", uid: 4242 }, own).read.includes("/proc"), "nor for a CLI that doesn't read it");
});

test("a terminal keeps its dedicated account alongside its listening sockets", () => {
  for (const tier of ["A", "A+B"]) {
    const isolation = { tier, uid: 4242 };
    const reach = ptyReach({ ...jailed, listens: 2 }, isolation, own);
    const { args } = ptyProgramIn(program, isolation, "/usr/local/bin/agentrun-jail", reach);
    assert.deepEqual(args.slice(3, 7), ["--pane-uid", "4242", "--listen", "2"]);
  }
});

test("a terminal's program in the jail: the jail runs it, every name kept by name alone with the terminal's; without it, as given", () => {
  const reach = ptyReach(jailed, { tier: "B" }, own);
  const jailedProgram = ptyProgramIn(program, { tier: "B" }, "/usr/local/bin/agentrun-jail", reach);
  assert.equal(jailedProgram.file, "/usr/local/bin/agentrun-jail");
  assert.equal(jailedProgram.cwd, "/w");
  const args = jailedProgram.args;
  assert.deepEqual(args.slice(0, 2), ["pane", "--parent"]);
  assert.deepEqual(args.slice(args.indexOf("--")), ["--", "/opt/claude/claude", "--model", "m"]);
  const kept = args.flatMap((arg, i) => (args[i - 1] === "--keep-env" ? [arg] : [])).sort();
  assert.deepEqual(kept, ["ANTHROPIC_AUTH_TOKEN", "COLORTERM", "PATH", "TERM"]);
  assert.ok(!args.join(" ").includes(SECRET_MARK), "no value on the jail's command line");
  assert.deepEqual(Object.keys(jailedProgram.env).sort(), kept, "the jail's own environment is the kept names alone");
  for (const port of [41000, 41001, 41002, 41003]) assert.ok(args.includes(String(port)), `connects to ${port}`);
  const bare = ptyProgramIn(program, { tier: "none", why: "gate" }, "/usr/local/bin/agentrun-jail", reach);
  assert.equal(bare.file, "/opt/claude/claude");
  assert.deepEqual(bare.args, program.args);
  assert.deepEqual(Object.keys(bare.env).sort(), ["ANTHROPIC_AUTH_TOKEN", "COLORTERM", "PATH", "TERM"], "without the jail, the same names");
});

test("a terminal's program in the network-only jail: --network-only, its ports, no read or write, every name kept by name alone", () => {
  const reach = ptyReach(jailed, { tier: "none", why: "gate" }, own);
  const held = ptyProgramIn(program, { tier: "none", why: "gate", network: { held: true } }, "/usr/local/bin/agentrun-jail", reach);
  assert.equal(held.file, "/usr/local/bin/agentrun-jail");
  const args = held.args;
  assert.deepEqual(args.slice(0, 3), ["pane", "--network-only", "--parent"]);
  assert.ok(!args.includes("--read") && !args.includes("--write"), "the network-only jail confines no file");
  assert.deepEqual(args.slice(args.indexOf("--")), ["--", "/opt/claude/claude", "--model", "m"]);
  for (const port of [41000, 41001, 41002, 41003]) assert.ok(args.includes(String(port)), `connects to ${port}`);
  assert.ok(!args.join(" ").includes(SECRET_MARK), "no value on the jail's command line");
  const open = ptyProgramIn(program, { tier: "none", why: "gate", network: { held: false, why: "no listener" } }, "/usr/local/bin/agentrun-jail", reach);
  assert.equal(open.file, "/opt/claude/claude", "its network open: as given");
  assert.ok(!args.includes("--listen"), "a CLI that names no listening socket gets none");
});

test("a CLI that listens (agy's language server): a tier keeps its file rules and the jail supplies both sockets", () => {
  const listening = { ...jailed, listens: 2 };
  const held = ptyProgramIn(program, { tier: "none", why: "gate", network: { held: true } }, "/usr/local/bin/agentrun-jail", ptyReach(listening, { tier: "none", why: "gate" }, own));
  assert.deepEqual(held.args.slice(0, 6), ["pane", "--network-only", "--parent", String(process.pid), "--listen", "2"]);
  const tier = ptyProgramIn(program, { tier: "B" }, "/usr/local/bin/agentrun-jail", ptyReach(listening, { tier: "B" }, own));
  assert.deepEqual(tier.args.slice(0, 5), ["pane", "--parent", String(process.pid), "--listen", "2"]);
  assert.ok(!tier.args.includes("--network-only"));
  for (const path of [...jailed.read, ...jailed.write, ...own.write]) assert.ok(tier.args.includes(path), path);
});

/** What `chunks` draw through a jailHead, and the lines it said. */
const throughHead = (chunks) => {
  const said = [];
  const head = jailHead((line) => said.push(line));
  return { shown: chunks.map((chunk) => head(chunk)).join(""), said };
};

test("the jail's own lines at the head of a terminal go to the log, never the screen, however the chunks fall", () => {
  const jail = "agentrun-jail: pane: network only: no file rule and no signal tier, its caller's uid; Landlock ABI 4; kernel 6.8.0; network: TCP held to loopback, connect to ports [41000 41001] alone\r\n";
  const cli = "\x1b[?1049h\x1b[Hwelcome";
  const want = ["agentrun-jail: pane: network only: no file rule and no signal tier, its caller's uid; Landlock ABI 4; kernel 6.8.0; network: TCP held to loopback, connect to ports [41000 41001] alone"];
  // Whole, with the CLI's first bytes in the same chunk.
  assert.deepEqual(throughHead([jail + cli]), { shown: cli, said: want });
  // A byte at a time.
  assert.deepEqual(throughHead([...(jail + cli)]), { shown: cli, said: want });
  // Two of the jail's lines (a gate and a warning), split mid-prefix and mid-line, the CLI after.
  const two = throughHead(["agentrun-", "jail: pane: gate\r\nagentrun-jail: pane: a war", "ning\n", cli, "more"]);
  assert.deepEqual(two, { shown: `${cli}more`, said: ["agentrun-jail: pane: gate", "agentrun-jail: pane: a warning"] });
});

test("a terminal whose output is not the jail's passes as it is, from its first byte, the jail's prefix later on included", () => {
  assert.deepEqual(throughHead(["\x1b[H", "agentrun-jail: pane: later\r\n"]), { shown: "\x1b[Hagentrun-jail: pane: later\r\n", said: [] });
  // A start that looks like the prefix and isn't: held until it tells, then all of it shown.
  assert.deepEqual(throughHead(["agent", "s here"]), { shown: "agents here", said: [] });
  // After the jail's lines, the prefix is the CLI's: shown.
  assert.deepEqual(throughHead(["agentrun-jail: pane: gate\n", "x", "agentrun-jail: mine\n"]), { shown: "xagentrun-jail: mine\n", said: ["agentrun-jail: pane: gate"] });
});

test("the head the jail's lines take is bounded: so many lines, so many bytes, then everything is shown", () => {
  const line = (i) => `agentrun-jail: pane: line ${i}\n`;
  const many = throughHead([Array.from({ length: JAIL_HEAD_LINES + 2 }, (_, i) => line(i)).join("")]);
  assert.equal(many.said.length, JAIL_HEAD_LINES);
  assert.equal(many.shown, line(JAIL_HEAD_LINES) + line(JAIL_HEAD_LINES + 1));
  // One line longer than the bound, never ended: shown once it passes the bound, not held for good.
  const long = `agentrun-jail: ${"x".repeat(JAIL_HEAD_BYTES)}`;
  assert.deepEqual(throughHead([long.slice(0, 100), long.slice(100)]), { shown: long, said: [] });
  // The bound is bytes, not characters: a line of three-byte characters past it in bytes, under it in characters, is
  // shown, ended or not.
  const wide = `agentrun-jail: ${"字".repeat(Math.ceil(JAIL_HEAD_BYTES / 3))}`;
  assert.ok(wide.length < JAIL_HEAD_BYTES && Buffer.byteLength(wide) > JAIL_HEAD_BYTES);
  assert.deepEqual(throughHead([wide]), { shown: wide, said: [] });
  assert.deepEqual(throughHead([`${wide}\n`]), { shown: `${wide}\n`, said: [] });
});

test("a reserved terminal uses its account with the full jail, the network jail and no jail", () => {
  const account = { helper: "/opt/runas", slot: 7, uid: 1008 };
  const terminal = { account, session: "term-1" };
  for (const isolation of [{ tier: "A", uid: 1008 }, { tier: "A+B", uid: 1008 }, { tier: "none", network: { held: true } }, { tier: "none" }]) {
    const reach = ptyReach({ ...jailed, listens: 2 }, isolation, own);
    const started = ptyProgramIn(program, isolation, "/opt/jail", reach, terminal);
    assert.equal(started.file, account.helper);
    assert.deepEqual(started.args.slice(0, 3), ["run", "7", "--"]);
    assert.ok(!started.args.join(" ").includes(SECRET_MARK));
    if (isolation.tier !== "none") {
      assert.deepEqual(started.args.slice(3, 13), ["/opt/jail", "pane", "--terminal-session", "term-1", "--parent", String(process.pid), "--pane-uid", "1008", "--listen", "2"]);
    } else if (isolation.network) {
      assert.deepEqual(started.args.slice(3, 6), ["/opt/jail", "pane", "--network-only"]);
      assert.ok(!started.args.includes("--terminal-session") && !started.args.includes("--pane-uid"));
    } else {
      assert.deepEqual(started.args.slice(3), [program.file, ...program.args]);
    }
  }
});
