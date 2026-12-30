// EXPERIMENTAL (AGENTRUN_EXPERIMENTAL_CODEX_TUI=1): a person's own agent CLI attached to a pane's live agent session.
//
// A run started with `pane: "codex"` runs a Codex session on its runner (runner/pane-loop.ts, runner/codex-attach.ts):
// `codex app-server` headless, its commands in a sandbox. The session listens on an ephemeral port of the runner
// (loopback, or the runner's live host when it is on another host than its server, live-reach.ts) behind a capability
// token minted on the runner, which hands the port and the token over in the store under the run's claim
// (store.agentAttaches, the token sealed), as a live viewer is handed over (browser-live.ts). The server reads the row for
// GET /v2/runs/{id}/attach/<cli>, a WebSocket on the owner's bearer, and proxies the person's socket to the session with
// the session's token in place of the bearer: the person's CLI never holds the session's token, and the session never
// sees the person's key. A pane parked while nothing used it is woken by the attach, which waits for its hand-over.
//
// What crosses is the agent CLI's own protocol (Codex's app-server JSON-RPC, pi's RPC), unread: the server checks who dials and
// where to, nothing else. The socket ends with the run (watched like a live viewer's) or the session's stop.
import { idlePaused, WAKE_HEADER } from "./idle-pause.js";
import { type AttachCaller, SESSION_CALLER } from "./run-caller.js";
import type { IncomingMessage } from "node:http";
import { connect, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { dialHost, isLiveHost, type LiveReach } from "./live-reach.js";
import { sealColumn, sealedAt, unsealColumn } from "./store/seal.js";
import type { Claim, Store } from "./store/store.js";

import { ATTACH_CLIS, type AttachCli, attachSlot, PI_CLI, RUN_ATTACH_CLIS, runAttachCliOf, runAttachHarnessOf } from "./attach-clis.js";
import { nativeOf } from "./native/binding.js";
import { harnessOfBody } from "./harness.js";
import { loginProviderOf } from "./run-launch.js";
import { refuseLoginTurnWhileEarlierRunner } from "./runner/presence.js";


/** The run and CLI an attach's path names (`/v2/runs/<run>/attach/<cli>`, `[path, run, cli]` as a match is), or
 *  undefined when it is no attach's or its CLI is none a run attaches: a pane's (ATTACH_CLIS) or a run's own
 *  (RUN_ATTACH_CLIS). */
export function attachRoute(path: string): readonly [string, string, AttachCli] | undefined {
  const match = /^\/v2\/runs\/([^/]+)\/attach\/([a-z-]+)$/.exec(path);
  const cli = [...ATTACH_CLIS, ...RUN_ATTACH_CLIS].find((one) => one === match?.[2]);
  return match && cli ? [match[0], match[1]!, cli] : undefined;
}

/** A session's token: 32 random bytes, base64url. */
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** What the run's process hands over for its session: where it answers, and its token. */
export type AttachHandover = { cli: AttachCli; port: number; token: string; host?: string; at?: number };

export type AgentAttachStore = Pick<Store, "agentAttaches">;

/** The runner hands `handover`'s session over under `claim`, its token sealed under `sealKey`: false when the claim is
 *  stale and nothing was written. */
export async function putAgentAttach(store: AgentAttachStore, sealKey: Buffer, claim: Claim, handover: AttachHandover): Promise<boolean> {
  if (!ATTACH_CLIS.includes(handover.cli) && !RUN_ATTACH_CLIS.includes(handover.cli)) throw new Error("a hand-over's CLI is not one a run attaches");
  if (!TOKEN.test(handover.token)) throw new Error("a hand-over's token is not a session's token");
  if (!(Number.isInteger(handover.port) && handover.port > 0 && handover.port < 65_536)) throw new Error("a hand-over's port is not a port");
  if (handover.host !== undefined && !isLiveHost(handover.host)) throw new Error("a hand-over's host is not a host");
  const slot = attachSlot(handover.cli);
  const sealed = sealColumn(sealKey, sealedAt.agentAttach(claim.runId, slot), handover.token);
  return store.agentAttaches.put(claim, { cli: slot, port: handover.port, sealed, ...(handover.host !== undefined ? { host: handover.host } : {}) });
}

/** Run `runId`'s live session for `cli`, its token opened, or undefined (none, or a row that does not read: never a throw). */
export async function readAgentAttach(store: AgentAttachStore, sealKey: Buffer, runId: string, cli: AttachCli): Promise<AttachHandover | undefined> {
  const slot = attachSlot(cli);
  const row = (await store.agentAttaches.of(runId)).find((one) => one.cli === slot);
  if (!row || !(Number.isInteger(row.port) && row.port > 0 && row.port < 65_536) || (row.host !== undefined && !isLiveHost(row.host))) return undefined;
  let token: string;
  try {
    token = unsealColumn(sealKey, sealedAt.agentAttach(runId, slot), row.sealed).toString("utf8");
  } catch {
    return undefined;
  }
  return TOKEN.test(token) ? { cli, port: row.port, token, at: row.at, ...(row.host !== undefined ? { host: row.host } : {}) } : undefined;
}

/** Whether run `runId` is a run with no pane whose own session takes `cli`'s TUI, by the one rule that decides it
 *  (attach-clis.ts runAttachCliOf: the Codex TUI on codex, Claude Code's on claude-agent, pi's on a pi run whose computer
 *  is a sandbox; runner/codex-run-front.ts, docs/codex-attach.md). */
export async function harnessAttach(store: Pick<Store, "runs" | "agents">, runId: string, cli: AttachCli): Promise<boolean> {
  const wanted = runAttachHarnessOf(cli);
  if (wanted === undefined) return false;
  const body = (await store.runs.launch(runId).catch(() => undefined))?.body as { pane?: unknown; harness?: unknown; place?: unknown; existing_computer?: unknown } | undefined;
  if (!body || typeof body !== "object" || body.pane !== undefined) return false;
  if (typeof body.harness === "string" && body.harness !== wanted) return false;
  // Its revision: its harness where its launch names none, and its computer.
  const run = await store.runs.get(runId);
  const revision = run ? await store.agents.revision(run.revisionId) : undefined;
  if (nativeOf(revision?.body)) return false;
  const harness = typeof body.harness === "string" ? body.harness : run ? harnessOfBody((revision?.body ?? {}) as { harness?: string }) : undefined;
  return runAttachCliOf(harness, revision?.body, body.place, body.existing_computer !== undefined) === cli;
}

/** How long an attach waits for a woken pane's session. */
export const WAKE_MS = 120_000;

/** Run `runId`'s live session for `cli`, as readAgentAttach reads it; a pane run parked with none (nothing used it) woken
 *  (store.runs.wake, again at each look while it is parked), its session's hand-over waited for up to `waitMs`, or until
 *  the run ends or `signal` aborts.
 *  Undefined: no session, and none coming. A run on its host's ChatGPT login is not woken while a runner that can't read
 *  its launch is there: thrown `unavailable` (503, retryable), the run left parked. */
export async function paneAttach(store: AgentAttachStore & Pick<Store, "runs" | "agents" | "runners">, sealKey: Buffer, runId: string, cli: AttachCli, opts: { readonly waitMs?: number; readonly signal?: AbortSignal; readonly wake?: boolean } = {}): Promise<AttachHandover | undefined> {
  const now = await readAgentAttach(store, sealKey, runId, cli);
  const run = await store.runs.get(runId);
  // Paused idle (idle-pause.ts): only an attach that asks to wakes it, and the hand-over left by its last claim is no
  // session.
  const paused = run !== undefined && idlePaused(run);
  if (paused && !opts.wake) return undefined;
  // Grok Build's and Muse Code's hand-overs are kept under pi's name (attachSlot), so a row there is `cli`'s only on a run
  // of its harness.
  if (now && !paused && (attachSlot(cli) !== PI_CLI || (await harnessAttach(store, runId, cli)))) return now;
  if (!run || (run.state !== "parked" && run.state !== "running" && run.state !== "queued")) return undefined;
  // A pane of `cli`, or a Codex-harness run, whose session hands its front over once it opens (a queued run's, too). A
  // harness run parked (on its cap, on a question) has no session to attach to: an attach wakes a pane alone.
  const harnessRun = await harnessAttach(store, runId, cli);
  const body = (await store.runs.launch(runId).catch(() => undefined))?.body as { pane?: unknown } | undefined;
  // A pane only of a CLI a pane still runs: a retired pane's run (Claude Code's) is never woken.
  if (!harnessRun && (body?.pane !== cli || !ATTACH_CLIS.includes(cli))) return undefined;
  if (harnessRun && run.state === "parked" && !paused) return undefined;
  const wake = async (): Promise<void> => {
    await refuseLoginTurnWhileEarlierRunner(store.runners, loginProviderOf(body));
    await store.runs.wake(runId);
  };
  if (run.state === "parked") await wake();
  for (const until = Date.now() + (opts.waitMs ?? WAKE_MS); Date.now() < until && !opts.signal?.aborted;) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    const handed = await readAgentAttach(store, sealKey, runId, cli);
    const later = await store.runs.get(runId);
    if (handed && !(later && idlePaused(later))) return handed;
    // A run that ended or was stopped while it was waited for (a pane stopping as the attach came) has none coming.
    if (!later || (later.state !== "parked" && later.state !== "running" && later.state !== "queued")) return undefined;
    if (later.state === "parked" && harnessRun && !idlePaused(later)) return undefined;
    // Still parked: woken again. A pane parks under its claim and lets the claim go after, and that release sets the
    // run's wake as the loop's end says (store.runs.wake), so a wake that came between the two is undone.
    if (later.state === "parked") await wake();
  }
  return undefined;
}

const refuse = (socket: Duplex, status: string): void => {
  if (socket.writable) socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  else socket.destroy();
};

/** The person's WebSocket handshake, checked by the caller (the owner's bearer), re-sent to the session with its own token
 *  in place of the bearer and no Origin, then piped both ways unread. A session on a runner on another host is dialled
 *  only when `reach` counts that host among this server's runners' (live-reach.ts dialHost); else 404. `onPiping`: once
 *  the session's bytes may be on the socket, so a later failure only ends it. Both sockets go with Nagle off: what crosses
 *  is a person's keystrokes and a terminal's frames, each small, and one held back for the last one's ACK is a
 *  round trip of lag on every keystroke typed fast. `dial`: the session's socket (tests). `caller`: the person as this
 *  server names them (server.ts callerOf), told to the session as AgentRun-Caller beside its token with its proof for the
 *  run (AgentRun-Caller-Proof, run-caller.ts callerProof), so each of their turns is checked as theirs (message-check.ts):
 *  the runner takes the name only with a proof that holds (provenCaller).
 */
export function proxyAgentAttach(req: IncomingMessage, socket: Duplex, head: Buffer, handover: AttachHandover, reach: LiveReach | undefined, onPiping?: () => void, dial: (options: { host: string; port: number; noDelay: boolean }) => Socket = (options) => connect(options), caller?: AttachCaller): void {
  const key = String(req.headers["sec-websocket-key"] ?? "");
  const version = String(req.headers["sec-websocket-version"] ?? "");
  if (!/^[A-Za-z0-9+/]{22}==$/.test(key) || version !== "13") return refuse(socket, "400 Bad Request");
  const host = dialHost(handover.host, reach);
  if (host === undefined) return refuse(socket, "404 Not Found");
  (socket as Partial<Socket>).setNoDelay?.(true);
  const upstream = dial({ host, port: handover.port, noDelay: true });
  let piping = false;
  upstream.once("connect", () => {
    const protocol = req.headers["sec-websocket-protocol"];
    upstream.write(
      [
        "GET / HTTP/1.1",
        `Host: ${host}:${handover.port}`,
        `Authorization: Bearer ${handover.token}`,
        ...(caller !== undefined && SESSION_CALLER.test(caller.caller) && /^[0-9a-f]{64}$/.test(caller.proof) ? [`AgentRun-Caller: ${caller.caller}`, `AgentRun-Caller-Proof: ${caller.proof}`] : []),
        ...(req.headers[WAKE_HEADER] !== undefined ? [`${WAKE_HEADER}: 1`] : []),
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
