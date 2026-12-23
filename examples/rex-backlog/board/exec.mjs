import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Runs a program and returns what it printed. An error carries the first line of what it said. */
export async function exec(command, args, options = {}) {
  try {
    const { stdout } = await run(command, args, { maxBuffer: 64 * 1024 * 1024, ...options });
    return stdout;
  } catch (error) {
    if (error.code === "ENOENT") throw new Error(`${command} is not installed`);
    const [line] = (error.stderr || error.message).trim().split("\n");
    throw new Error(`${command} ${args[0]}: ${line}`);
  }
}
