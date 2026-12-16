// The image's one-shot M4A reader accepts only stdin. Missing binary, overload,
// malformed output and cancellation all leave the length unknown.
import { execFile } from "node:child_process";

const READER = "/usr/local/bin/agentrun-audio-samples";
const LIMIT = 32 * 1024 * 1024;
let active = 0;

/** Seconds of audio decoded from a bounded file. Only tests supply a different binary or deadline. */
export async function audioSamples(input: Uint8Array, signal: AbortSignal, { binary = READER, timeout = 5000 } = {}): Promise<number | undefined> {
  if (active >= 2 || signal.aborted || input.length < 12 || input.length >= LIMIT ||
      Buffer.from(input.buffer, input.byteOffset + 4, 4).toString("latin1") !== "ftyp") return undefined;
  active++;
  try {
    return await new Promise<number | undefined>((resolve) => {
      const child = execFile(binary, [], {
        env: {}, timeout, signal, killSignal: "SIGKILL", maxBuffer: 64, encoding: "utf8",
      }, (error, stdout) => {
        const seconds = !error && !signal.aborted && /^\d{1,4}\.\d{6}\n$/.test(stdout) ? Number(stdout) : 0;
        resolve(seconds > 0 && seconds <= 1800 ? seconds : undefined);
      });
      // A refused file or an early exit can close the pipe before the write finishes.
      child.stdin?.on("error", () => child.kill("SIGKILL"));
      child.stdin?.end(input);
    });
  } catch {
    return undefined;
  } finally {
    active--;
  }
}
