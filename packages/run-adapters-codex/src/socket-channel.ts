// The drive's connection to an app-server that listens on a unix socket (`codex app-server --listen unix://PATH`), as the
// same LineChannel a child's stdio is: one JSON message each way per WebSocket text frame, which is what Codex speaks on
// that socket. The child itself still says when the session ended (`exited`) and what it last wrote (`stderrTail`).
// Other clients may join the same socket (a person's own Codex TUI, `codex --remote`): Codex serves them all, and this
// is one of them.
import { lstat, realpath } from "node:fs/promises";
import WebSocket from "ws";
import type { LineChannel, SessionProcess } from "./host/process.js";

/** How long app-server may take to make its socket, and how often it is looked for meanwhile. */
const SOCKET_WAIT_MS = 30_000;
const SOCKET_POLL_MS = 25;

/** Connects to app-server's socket at `path` once `proc` has made it. Ending the channel stops the child, since a
 *  socket's app-server, unlike a stdio one, outlives its clients. */
export async function socketChannel(proc: SessionProcess, path: string, signal: AbortSignal): Promise<LineChannel> {
  const until = Date.now() + SOCKET_WAIT_MS;
  for (;;) {
    if (signal.aborted) throw signal.reason ?? new Error("agentrun-harness-codex: the drive stopped");
    if (!proc.alive()) throw new Error(`codex app-server exited before it listened: ${proc.stderrTail().slice(-600)}`);
    if (await lstat(path).then(() => true, () => false)) break;
    if (Date.now() > until) throw new Error(`codex app-server made no socket in ${SOCKET_WAIT_MS / 1000} s: ${proc.stderrTail().slice(-600)}`);
    await new Promise((r) => setTimeout(r, SOCKET_POLL_MS));
  }
  // Codex links PATH to a socket of its own (a unix socket's path has a length limit): the link's target is the socket.
  const ws = new WebSocket(`ws+unix://${await realpath(path)}:/`, { perMessageDeflate: false });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  const queue: string[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  ws.on("message", (data) => {
    queue.push(data.toString());
    wake?.();
  });
  ws.on("close", () => {
    closed = true;
    wake?.();
  });
  ws.on("error", () => {});
  return {
    send: (line) => {
      if (ws.readyState !== WebSocket.OPEN) return false;
      ws.send(JSON.stringify(line));
      return true;
    },
    end: () => {
      ws.close();
      proc.kill("SIGTERM");
    },
    lines: (): AsyncIterableIterator<string> => ({
      [Symbol.asyncIterator]() {
        return this;
      },
      async next(): Promise<IteratorResult<string>> {
        for (;;) {
          const line = queue.shift();
          if (line !== undefined) return { value: line, done: false };
          if (closed) return { value: undefined, done: true };
          await new Promise<void>((r) => (wake = r));
          wake = undefined;
        }
      },
    }),
    exited: proc.exited,
    stderrTail: () => proc.stderrTail(),
  };
}
