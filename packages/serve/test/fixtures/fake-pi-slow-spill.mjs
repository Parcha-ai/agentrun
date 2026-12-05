#!/usr/bin/env node
// A stand-in for pi's RPC mode (`pi --mode rpc`), for a pane's front: it answers every command, and a person's
// `!command` (`bash`) as pi 1.5.2 did when it cut the output. pi writes the whole output to an output file in its
// TMPDIR; 1.5.2 answered once the command ended, before that file was flushed and closed (its executor ended the file's
// stream and returned without waiting for it; 1.8.0 waits). Here that gap is held open. The answer goes out with the file's first half
// written and the file still open; the second half follows HOLD_MS later, then the file is closed. A front that copies
// the file on the answer alone copies half of it.
import { closeSync, openSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";

const HOLD_MS = 400;
const say = (line) => process.stdout.write(`${JSON.stringify(line)}\n`);

createInterface({ input: process.stdin }).on("line", (text) => {
  let command;
  try {
    command = JSON.parse(text);
  } catch {
    return;
  }
  const { id, type } = command;
  if (type === "get_state") return say({ type: "response", id, command: type, success: true, data: { model: { id: "stand-in" }, sessionId: "s" } });
  if (type !== "bash") return say({ type: "response", id, command: type, success: true });
  // `seq 1 40000`'s output, as pi would have it: the file holds it whole, the answer its last lines.
  const whole = Array.from({ length: 40_000 }, (_, i) => `${i + 1}\n`).join("");
  const path = join(process.env.TMPDIR ?? "/tmp", `pi-bash-${randomBytes(8).toString("hex")}.log`);
  const fd = openSync(path, "wx", 0o600);
  const half = Math.floor(whole.length / 2);
  writeSync(fd, whole.slice(0, half));
  say({ type: "response", id, command: "bash", success: true, data: { output: whole.slice(-2_000), exitCode: 0, cancelled: false, truncated: true, fullOutputPath: path } });
  setTimeout(() => {
    writeSync(fd, whole.slice(half));
    closeSync(fd);
  }, HOLD_MS);
});
