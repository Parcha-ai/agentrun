// Installed with --import in the CLI fixture process. Only start.mjs sees the scripted child and npm parent.
import assert from "node:assert/strict";
import { execFileSync as exec } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFileSync as read, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { PassThrough } from "node:stream";
import { setImmediate as turn } from "node:timers/promises";

export { closeSync, constants, fchmodSync, mkdirSync, openSync, realpathSync, writeSync } from "node:fs";

const scenario = process.env.START_CHILD_SCENARIO;
const npm = () => npmGone ? "test launcher" : "npm exec";
let npmGone = false;
export function readFileSync(path, ...args) {
  if (scenario === "npm-parent" && path === `/proc/${process.ppid}/cmdline`) return npm();
  return read(path, ...args);
}
export function execFileSync(command, args, options) {
  if (scenario === "npm-parent" && command === "ps" && args.join(" ") === `-o args= -p ${process.ppid}`) return npm();
  return exec(command, args, options);
}

registerHooks({ resolve(specifier, context, next) {
  if ((specifier === "node:child_process" || specifier === "node:fs") && context.parentURL?.endsWith("/lib/start.mjs")) {
    return { url: import.meta.url, shortCircuit: true };
  }
  return next(specifier, context);
} });

const events = [];
const timers = new Set();
const originalTimers = { setTimeout, clearTimeout, setInterval, clearInterval };
function schedule(kind, callback, delay, args) {
  const timer = { kind, delay, run: () => callback(...args), unref() { return this; } };
  timers.add(timer);
  events.push([kind, delay]);
  return timer;
}
function clear(timer) {
  if (timers.delete(timer)) events.push(["clear", timer.delay]);
}
function fire(delay) {
  const timer = [...timers].find((one) => one.delay === delay);
  assert.ok(timer, `expected the ${delay} ms timer to be armed`);
  if (timer.kind === "timeout") timers.delete(timer);
  events.push(["fire", delay]);
  timer.run();
}

export function spawn(launcher) {
  assert.match(launcher, /\/launcher\/agentrun-serve$/);
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  if (scenario !== "spawn-error") child.pid = 123;
  child.kill = (signal) => {
    events.push(["kill", signal]);
    if (scenario === "forwarded" || scenario === "npm-parent") child.emit("exit", null, signal);
    return true;
  };
  Object.assign(globalThis, {
    setTimeout: (callback, delay, ...args) => schedule("timeout", callback, delay, args), clearTimeout: clear,
    setInterval: (callback, delay, ...args) => schedule("interval", callback, delay, args), clearInterval: clear,
  });
  // main installs the handlers and arms the first timer before this turn begins.
  void turn().then(() => drive(child)).then(() => {
    writeFileSync(process.env.START_CHILD_TRACE, JSON.stringify(events));
    Object.assign(globalThis, originalTimers);
  }).catch((error) => { setImmediate(() => { throw error; }); });
  return child;
}

const ready = "Open http://127.0.0.1:7399/\n";
const lateSignIn = "at=2026-11-01T00:00:00.000Z event=chatgpt chatgpt=sign_in_failed reason=authorize_other\n";
async function close(child) {
  child.stdout.end();
  child.stderr.end();
  await turn();
  child.emit("close");
  await turn();
}

async function drive(child) {
  switch (scenario) {
    case "tail":
      child.stdout.end("Opening the store\n");
      child.emit("exit", 3, null);
      await turn();
      child.stderr.write("Last stderr after exit\n");
      await close(child);
      return;
    case "buffered-open":
      child.emit("exit", 3, null);
      child.stdout.write(`Boxes: held notice\n${ready}`);
      await turn();
      child.stdout.write(lateSignIn);
      await close(child);
      return;
    case "warming":
      child.stdout.write("Starting http://127.0.0.1:7399/\n");
      await turn();
      if ([...timers].some((timer) => timer.delay === 60_000)) {
        fire(60_000);
        await turn();
      }
      child.stdout.write(ready);
      child.emit("exit", 0, null);
      await close(child);
      return;
    case "forwarded":
    case "spontaneous":
    case "npm-parent":
      child.stdout.write(ready);
      await turn();
      if (scenario === "forwarded") process.emit("SIGHUP");
      else if (scenario === "spontaneous") child.emit("exit", null, "SIGTERM");
      else { npmGone = true; fire(1000); }
      await close(child);
      return;
    case "spawn-error":
      child.emit("error", new Error("Fixture spawn EACCES"));
      await close(child);
      return;
    case "stdout-ended":
    case "running-error":
      child.stdout.end("Opening the store\n");
      await turn();
      if (scenario === "stdout-ended") fire(2_000);
      else child.emit("error", new Error("Fixture error after spawn"));
      await turn();
      child.emit("exit", null, "SIGTERM");
      await turn();
      await close(child);
      return;
    case "timeout":
      for (const delay of [60_000, 10_000, 5_000, 2_000]) {
        fire(delay);
        await turn();
      }
      await close(child);
      return;
    default:
      assert.fail(`unknown scenario ${scenario}`);
  }
}
