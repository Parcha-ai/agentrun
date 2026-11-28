// EXPERIMENTAL (AGENTRUN_EXPERIMENTAL_CODEX_TUI=1): a person's own agent CLI attached to a held run's live agent session.
//
// A run started with `hold: true, hold_tui: "codex"` runs, while its computer is held for its owner, a Codex session of
// its own in the run's process on the runner (runner/codex-attach.ts): `codex app-server` headless, its tools in the
// run's computer. The session listens on an ephemeral port of the runner (loopback, or the runner's live host when it is
// on another host than its server, live-reach.ts) behind a capability token minted in the run's process. The runner
// hands the port and the token over in the store under the run's claim (store.agentAttaches, the token sealed), as a
// live viewer is handed over (browser-live.ts). The server reads the row for GET /v2/runs/{id}/attach, a WebSocket on
// the owner's bearer, and proxies the person's socket to the session with the session's token in place of the bearer:
// the person's CLI never holds the session's token, and the session never sees the person's key.
//
// What crosses is the agent CLI's own protocol (Codex's app-server JSON-RPC), unread: the server checks who dials and
// where to, nothing else. The socket ends with the run (watched like a live viewer's) or the session's stop.
import type { IncomingMessage } from "node:http";
import { connect } from "node:net";
import type { Duplex } from "node:stream";
import { dialHost, isLiveHost, type LiveReach } from "./live-reach.js";
import { sealColumn, sealedAt, unsealColumn } from "./store/seal.js";
import type { AttachCli, Claim, Store } from "./store/store.js";

import { ATTACH_CLIS } from "./attach-clis.js";

export { ATTACH_CLIS, CODEX_TUI_FLAG } from "./attach-clis.js";

/** A session's token: 32 random bytes, base64url. */
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** What the run's process hands over for its session: where it answers, and its token. */
export type AttachHandover = { cli: AttachCli; port: number; token: string; host?: string; at?: number };

export type AgentAttachStore = Pick<Store, "agentAttaches">;

/** The runner hands `handover`'s session over under `claim`, its token sealed under `sealKey`: false when the claim is
 *  stale and nothing was written. */
export async function putAgentAttach(store: AgentAttachStore, sealKey: Buffer, claim: Claim, handover: AttachHandover): Promise<boolean> {
  if (!ATTACH_CLIS.includes(handover.cli)) throw new Error("a hand-over's CLI is not one a run attaches");
  if (!TOKEN.test(handover.token)) throw new Error("a hand-over's token is not a session's token");
  if (!(Number.isInteger(handover.port) && handover.port > 0 && handover.port < 65_536)) throw new Error("a hand-over's port is not a port");
  if (handover.host !== undefined && !isLiveHost(handover.host)) throw new Error("a hand-over's host is not a host");
  const sealed = sealColumn(sealKey, sealedAt.agentAttach(claim.runId, handover.cli), handover.token);
  return store.agentAttaches.put(claim, { cli: handover.cli, port: handover.port, sealed, ...(handover.host !== undefined ? { host: handover.host } : {}) });
}

/** `cli`'s hand-over goes (every one of the run's with none). */
export const dropAgentAttach = (store: AgentAttachStore, claim: Claim, cli?: AttachCli): Promise<void> => store.agentAttaches.drop(claim, cli);

/** Run `runId`'s live session for `cli`, its token opened, or undefined (none, or a row that does not read: never a throw). */
export async function readAgentAttach(store: AgentAttachStore, sealKey: Buffer, runId: string, cli: AttachCli): Promise<AttachHandover | undefined> {
  const row = (await store.agentAttaches.of(runId)).find((one) => one.cli === cli);
  if (!row || !(Number.isInteger(row.port) && row.port > 0 && row.port < 65_536) || (row.host !== undefined && !isLiveHost(row.host))) return undefined;
  let token: string;
  try {
    token = unsealColumn(sealKey, sealedAt.agentAttach(runId, cli), row.sealed).toString("utf8");
  } catch {
    return undefined;
  }
  return TOKEN.test(token) ? { cli, port: row.port, token, at: row.at, ...(row.host !== undefined ? { host: row.host } : {}) } : undefined;
}

const refuse = (socket: Duplex, status: string): void => {
  if (socket.writable) socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  else socket.destroy();
};

/** The person's WebSocket handshake, checked by the caller (the owner's bearer), re-sent to the session with its own token
 *  in place of the bearer and no Origin, then piped both ways unread. A session on a runner on another host is dialled
 *  only when `reach` counts that host among this server's runners' (live-reach.ts dialHost); else 404. `onPiping`: once
 *  the session's bytes may be on the socket, so a later failure only ends it. */
export function proxyAgentAttach(req: IncomingMessage, socket: Duplex, head: Buffer, handover: AttachHandover, reach: LiveReach | undefined, onPiping?: () => void): void {
  const key = String(req.headers["sec-websocket-key"] ?? "");
  const version = String(req.headers["sec-websocket-version"] ?? "");
  if (!/^[A-Za-z0-9+/]{22}==$/.test(key) || version !== "13") return refuse(socket, "400 Bad Request");
  const host = dialHost(handover.host, reach);
  if (host === undefined) return refuse(socket, "404 Not Found");
  const upstream = connect({ host, port: handover.port });
  let piping = false;
  upstream.once("connect", () => {
    const protocol = req.headers["sec-websocket-protocol"];
    upstream.write(
      [
        "GET / HTTP/1.1",
        `Host: ${host}:${handover.port}`,
        `Authorization: Bearer ${handover.token}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${key}`,
        "Sec-WebSocket-Version: 13",
        ...(typeof protocol === "string" && /^[\w ,.-]{1,200}$/.test(protocol) ? [`Sec-WebSocket-Protocol: ${protocol}`] : []),
        "",
        "",
      ].join("\r\n"),
    );
    if (head.length) upstream.write(head);
    piping = true;
    onPiping?.();
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on("error", () => {
    if (piping) socket.destroy();
    else refuse(socket, "502 Bad Gateway");
    upstream.destroy();
  });
  socket.on("error", () => upstream.destroy());
  socket.on("close", () => upstream.destroy());
  upstream.on("close", () => socket.destroy());
}
