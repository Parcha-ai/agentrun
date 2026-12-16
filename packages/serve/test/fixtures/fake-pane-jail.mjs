#!/usr/bin/env node
// A stand-in for `agentrun-jail pane` (runner/pane-jail.ts) where a test is about the pane, not its jail: the real one
// needs a uid of its own or Linux 6.12, which a test runner may not have (codex-pane-jail.test.mjs runs the real one).
// It reads the jail's arguments as the real one does and holds what a test can see of them: it refuses, as the real one
// does (exit 126, "nothing ran"), a --parent that isn't its parent, a --read or --write path that is missing, a
// program outside its read set, a --connect below 1024, and an environment value on its command line; it starts the
// program with the --keep-env names alone; and it writes what it was given to `jail-args.json` in its working folder.
// With --network-only, the network-only jail: no read or write set, and its gate line says so; --listen N, the listening
// sockets it makes for the CLI, only there. (refusing-pane-jail.sh
// refuses every pane, the network-only one too, as the real one does on a host with neither tier and no listener.)
import { spawn } from "node:child_process";
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";

const refuse = (why) => {
  process.stderr.write(`agentrun-jail: ${why}; nothing ran\n`);
  process.exit(126);
};
const [mode, ...rest] = process.argv.slice(2);
if (mode !== "pane") refuse(`no mode ${mode}`);
const given = { parent: 0, read: [], write: [], connect: [], keepEnv: [], networkOnly: false, listens: 0 };
let at = 0;
for (; at < rest.length && rest[at] !== "--"; at += 2) {
  if (rest[at] === "--network-only") {
    given.networkOnly = true;
    at -= 1;
    continue;
  }
  const [flag, value] = [rest[at], rest[at + 1]];
  if (value === undefined) refuse(`${flag} needs a value`);
  if (flag === "--parent") given.parent = Number(value);
  else if (flag === "--read") given.read.push(value);
  else if (flag === "--write") given.write.push(value);
  else if (flag === "--connect") given.connect.push(Number(value));
  else if (flag === "--keep-env") given.keepEnv.push(value);
  else if (flag === "--listen") given.listens = Number(value);
  else if (flag === "--memory") given.memory = Number(value);
  else if (flag === "--data") given.data = Number(value);
  else refuse(`no flag ${flag}`);
}
const [program, ...args] = rest.slice(at + 1);
if (("memory" in given || "data" in given) && (given.memory !== 2 ** 41 || given.data !== 2 ** 32)) refuse("unexpected memory limits");
if (given.parent !== process.ppid) refuse(`parent: its caller, pid ${given.parent}, is not its parent (pid ${process.ppid})`);
if (!program) refuse("no program");
// Every --read and --write path is opened for its rule, as the real one opens it: one missing refuses the pane.
for (const path of [...given.read, ...given.write]) if (!existsSync(path)) refuse(`${path}: no such file or directory`);
const inside = (path, roots) => roots.some((root) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep));
// The network-only jail confines no file: it refuses a read or write set, and has none to hold the program to.
if (given.networkOnly && given.read.length + given.write.length > 0) refuse("--network-only confines no file: --read and --write would name a confinement it doesn't give");
// Its listening sockets are the network-only jail's alone (pane_listen.go).
if (given.listens && !given.networkOnly) refuse("--listen needs --network-only: a pane at a tier takes no listening socket");
if (given.listens && !(given.listens >= 1 && given.listens <= 8)) refuse(`--listen ${given.listens}: a pane listens on 1 to 8 sockets`);
if (!given.networkOnly && !inside(realpathSync(program), given.read.map((p) => realpathSync(p)))) refuse(`${program} is outside its read set`);
for (const port of given.connect) if (!(port >= 1024 && port <= 65535)) refuse(`--connect ${port}: below 1024`);
for (const arg of rest) if (/^[A-Z_][A-Z0-9_]*=/.test(arg)) refuse(`an environment value on its command line: ${arg.split("=")[0]}`);
// Its tier, as the real one says it once its gate holds (runner/pane-jail.ts paneIsolation reads it), or that it holds
// the network alone (pane-jail.ts paneNetwork reads that).
process.stderr.write(given.networkOnly ? "agentrun-jail: pane: network only: a stand-in's\n" : "agentrun-jail: gate: tier B: a stand-in's\n");
const env = Object.fromEntries(given.keepEnv.filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]]));
writeFileSync(join(process.cwd(), "jail-args.json"), JSON.stringify({ ...given, program, args, envNames: Object.keys(process.env) }));
const child = spawn(program, args, { env, stdio: "inherit" });
// The real jail's end: a signal to it kills the pane outright (pane.go reapPane). FAKE_PANE_JAIL_END, in the jail's own
// environment (a test's wrapper sets it; never kept for the CLI), names a file that says how the pane ended.
let jailSignal = null;
for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"]) process.on(signal, () => ((jailSignal ??= signal), child.kill("SIGKILL")));
child.on("exit", (code, signal) => {
  if (process.env.FAKE_PANE_JAIL_END) writeFileSync(process.env.FAKE_PANE_JAIL_END, JSON.stringify({ code, signal, jailSignal }));
  process.exit(code ?? (signal ? 128 : 1));
});
