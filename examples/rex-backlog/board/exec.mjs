import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const TIMEOUT_MS = 120_000;

/** Runs a program and returns what it printed. An error carries the first line of what it said, and its exit code. */
export async function exec(command, args, options = {}) {
  try {
    const { stdout } = await run(command, args, {
      maxBuffer: 64 * 1024 * 1024,
      timeout: TIMEOUT_MS,
      ...options,
    });
    return stdout;
  } catch (error) {
    if (error.code === "ENOENT") throw new Error(`${command} is not installed`);
    if (error.killed) throw new Error(`${command} ${args[0]} took too long`);
    const [line] = (error.stderr || error.message).trim().split("\n");
    throw Object.assign(new Error(`${command} ${args[0]}: ${line}`), { code: error.code });
  }
}
