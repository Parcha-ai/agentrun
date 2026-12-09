// EXPERIMENTAL (runner/pty-pane.ts): where a PTY pane's CLI runs. In the pane's jail where it holds, its terminal made
// outside it and every environment name kept by name; a CLI that reads its own /proc (Claude Code: Bun, glibc's stack
// bounds) only under tier A, a uid of the pane's own, since /proc under tier B alone would give it the server's
// environment; without the jail, the program as its setup gave it. Either way, its environment is its setup's names and
// the terminal's, never the runner's.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ptyIsolation, ptyProgramIn, ptyReach } from "../dist/runner/pty-pane.js";

/** A value no command line may show: the stand-in of the proxy's key. */
const SECRET_MARK = "kept-by-name-only";
const program = { file: "/opt/claude/claude", args: ["--model", "m"], cwd: "/w", env: { PATH: "/usr/bin", ANTHROPIC_AUTH_TOKEN: SECRET_MARK } };
const jailed = { probe: "/opt/claude/claude", path: "/usr/bin", read: ["/opt/claude", "/usr/lib"], write: ["/h", "/w"], connect: [41003] };
const own = { write: ["/private"], connect: [41000, 41001, 41002] };

test("a CLI that reads /proc runs in the jail only under tier A; under tier B alone, without it, saying why", () => {
  const proc = { proc: "Claude Code reads its own /proc/self at its start" };
  assert.deepEqual(ptyIsolation({ tier: "A" }, proc), { tier: "A" });
  assert.deepEqual(ptyIsolation({ tier: "A+B" }, proc), { tier: "A+B" });
  const none = ptyIsolation({ tier: "B" }, proc);
  assert.equal(none.tier, "none");
  assert.match(none.why, /^Claude Code reads its own \/proc\/self at its start, and a pane reads \/proc only with a uid of its own \(tier A\); this host gives tier B alone$/);
  assert.deepEqual(ptyIsolation({ tier: "B" }, {}), { tier: "B" }, "a CLI that reads no /proc keeps tier B");
  const host = { tier: "none", why: "gate: no Landlock" };
  assert.deepEqual(ptyIsolation(host, proc), host, "the host's own none stands");
});

test("a CLI the jail can't hold at any tier (it listens on loopback) runs without it wherever the jail holds, saying why; the host's own none stands", () => {
  const listens = { unjailed: "agy's language server listens on loopback, and the pane jail takes no listening socket" };
  for (const tier of ["A", "B", "A+B"]) {
    const none = ptyIsolation({ tier }, listens);
    assert.equal(none.tier, "none");
    assert.equal(none.why, `agy's language server listens on loopback, and the pane jail takes no listening socket; the jail here would give tier ${tier}`);
  }
  const host = { tier: "none", why: "gate: no Landlock" };
  assert.deepEqual(ptyIsolation(host, listens), host);
  assert.deepEqual(ptyIsolation({ tier: "A" }, { ...listens, proc: "reads /proc" }).tier, "none", "unjailed wins over proc");
});

test("its reach: its reads, /proc only under tier A, its writes and the private folder, the session's ports and its own", () => {
  const withProc = { ...jailed, proc: "reads /proc" };
  assert.deepEqual(ptyReach(withProc, { tier: "A" }, own), { read: ["/opt/claude", "/usr/lib", "/proc"], write: ["/h", "/w", "/private"], connect: [41000, 41001, 41002, 41003] });
  assert.ok(!ptyReach(withProc, { tier: "B" }, own).read.includes("/proc"), "never /proc under tier B");
  assert.ok(!ptyReach(withProc, { tier: "none", why: "x" }, own).read.includes("/proc"));
  assert.ok(!ptyReach(jailed, { tier: "A" }, own).read.includes("/proc"), "nor for a CLI that doesn't read it");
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
});
