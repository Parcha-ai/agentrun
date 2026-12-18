// EXPERIMENTAL (a pane, pane-loop.ts): a pane's tool bridge, on the runner's loopback, between a CLI's tools and the
// agent's sandbox. Each operation is a POST of one JSON body behind the bridge's own token (32 random bytes, in a file of
// the claim's private folder, 0600, which the CLI's tools read and the sandbox never sees): a file's probe, read or write,
// a command, or (for pi) one of its output files kept in the sandbox. Each runs in the sandbox as one program over the
// computer protocol's process calls (pi-box.ts), and its answer streams back as JSON lines: `{output}` (base64 bytes, as
// they come), then `{done}` or `{failed, code?}` (a file's failure keeps Node's code). A client gone stops its program
// (the sandbox's process killed).
//
// Its clients: a pi pane's extension (pi-pane-extension.ts, inside pi), the pane MCP server's file tools (pane-mcp.ts,
// pi's same definitions, for a CLI that takes its tools from MCP), and Claude's shell prefix (pane-sh.ts).
//
// The sandbox is the session's (sharedBox): got when an operation first needs it, and each operation work on the
// session's one clock while it runs, so the sandbox never goes under it.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { ActivityClock } from "./activity-clock.js";
import { BOX_CWD, type CodexBox, type SharedBox } from "./codex-attach.js";
import { CommandOutcomeUnknown } from "./codex-front.js";
import { BRIDGE_ENV, BRIDGE_TOKEN_ENV, imageMimeType } from "./pi-pane-extension.js";
import { boxExec, boxProbe, boxRead, boxWrite, ProcessStartTimeout } from "./pi-box.js";
import { grantGuard, type GrantGuard, type PaneSecrets, StaleGrant } from "../onepassword/pane-secrets.js";
import { byteMask, commandMask, streamMask } from "../onepassword/screen-mask.js";
import { secretExec } from "../onepassword/secret-command.js";
import { until } from "../until.js";
import type { CommandEnv } from "./operator-github.js";
import type { PaneCommon } from "./pane-drivers.js";

/** Where the bridge listens: the runner's loopback, for the CLI alone (the runner's child). */
const LOOPBACK = "127.0.0.1";

/** Whether `header` is `Bearer <token>`, compared in constant time. */
export function bearerIs(header: unknown, token: string): boolean {
  const given = Buffer.from(typeof header === "string" && header.startsWith("Bearer ") ? header.slice(7) : "");
  const want = Buffer.from(token);
  return given.length === want.length && timingSafeEqual(given, want);
}

/** A CLI's output file (pi's: the whole text of a result it cut) kept in the sandbox by `/keep`: the pane's own, which
 *  checks the file is one of the CLI's, copies it in (on the sandbox's clock, boxWork) and answers its path there; it
 *  rejects a file it keeps not, with why. pi's keeps each file once, whoever asks (pi-attach.ts keepOutput). */
export type BridgeKeep = (from: string, signal?: AbortSignal) => Promise<string>;

/** `work` on the sandbox's client (the session's, got when first needed), work on the session's clock while it runs. */
export async function boxWork<T>(box: SharedBox<CodexBox>, clock: ActivityClock, work: (client: CodexBox["client"]) => Promise<T>): Promise<T> {
  clock.work.start();
  let held: CodexBox | undefined;
  let timedOut = false;
  try {
    held = await box.get(() => undefined);
    return await work(held.client);
  } catch (error) {
    timedOut = error instanceof ProcessStartTimeout;
    throw error;
  } finally {
    clock.work.end(Date.now());
    if (timedOut && held) void box.drop("process start timed out", held, "idle");
  }
}

export type PaneBridgeOptions = {
  readonly box: SharedBox<CodexBox>;
  /** Hold the saved connection stable through dispatch, releasing the claim lock before awaiting the command. */
  readonly claim?: PaneCommon["claim"];
  /** The claim's private folder: the token's file. */
  readonly dir: string;
  /** The session's one activity clock: each operation is work on it. */
  readonly clock: ActivityClock;
  /** A command's text as the sandbox runs it (a CLI's own working directory linked there first, pane-sh.ts). */
  readonly command?: (command: string) => string;
  /** `/keep`, for a CLI whose output files go in the sandbox; none, no such operation. */
  readonly keep?: BridgeKeep;
  /** The keys the owner granted the pane's agent (onepassword/pane-secrets.ts), for a command that asks for them with
   *  `agentrun-secret` (onepassword/secret-command.ts). None: every such command is refused unsent. */
  readonly secrets?: PaneSecrets;
  /** The run's operator GitHub tokens (operator-github.ts), for a run launched with `github: "operator"`: each command's
   *  environment gets the token's variables, and what the CLI is shown is cut of every token handed. None: no token. */
  readonly github?: PaneGithub;
};

/** What the bridge needs of a run's operator tokens: a command's environment, and every token handed so far. */
export type PaneGithub = { readonly commandEnv: CommandEnv; shown(): readonly string[] };

/** The bridge, listening: where it answers, its token's file, the environment a client reads both from, and its close. */
export type PaneBridge = { readonly url: string; readonly tokenFile: string; readonly env: Readonly<Record<string, string>>; close(): Promise<void> };

type Operation = (body: Record<string, unknown>, output: (data: Buffer) => void, signal: AbortSignal) => Promise<unknown>;

/** Dispatch under the claim lock. Wait for the process outside it, including cleanup if the claim was lost. */
async function guardedExec(guard: GrantGuard, claim: PaneBridgeOptions["claim"], signal: AbortSignal, start: (active: AbortSignal) => ReturnType<typeof boxExec>) {
  const cancel = new AbortController();
  const active = AbortSignal.any(claim ? [signal, claim.signal, cancel.signal] : [signal, cancel.signal]);
  let pending: ReturnType<typeof boxExec> | undefined;
  const dispatch = async (...args: Parameters<GrantGuard>) => {
    active.throwIfAborted();
    const check = await guard(...args);
    active.throwIfAborted();
    check();
    pending = start(active);
    pending.catch(() => undefined);
    return { answer: pending };
  };
  let sent;
  try {
    sent = claim ? await claim.underClaim(dispatch) : await dispatch();
  } catch (error) {
    if (!pending) throw error;
    cancel.abort();
    await pending.catch(() => undefined);
    throw new CommandOutcomeUnknown();
  }
  return sent.answer;
}

export async function startPaneBridge(opts: PaneBridgeOptions): Promise<PaneBridge> {
  const { box, clock, keep } = opts;
  const inBox = <T>(work: (client: CodexBox["client"]) => Promise<T>): Promise<T> => boxWork(box, clock, work);
  const token = randomBytes(32).toString("base64url");
  const tokenFile = join(opts.dir, "bridge-token");
  await writeFile(tokenFile, token, { mode: 0o600 });
  // Each path's body names a path in the sandbox (absolute, as the tools resolve it in /workspace) or a command.
  const pathOf = (body: Record<string, unknown>) => {
    if (typeof body.path !== "string" || !body.path.startsWith("/")) throw new Error("a file operation takes an absolute path");
    return body.path;
  };
  // What the CLI is shown of the sandbox (a command's output, a file it reads to show), cut of every value a command of
  // the pane was given (screen-mask.ts): neither the CLI nor its model gets one, so no screen shows it. One mask per
  // call, a value split across its chunks too. A read that is not shown (an edit's, which writes the file back) gets
  // the bytes as they are: a cut there would write the *s over the key.
  const secrets = opts.secrets;
  const github = opts.github;
  const values = () => [...(secrets?.shown() ?? []), ...(github?.shown() ?? [])];
  const shown = (text: string) => streamMask(values)(text);
  const operations: Record<string, Operation> = {
    "/probe": (body, _output, signal) => inBox(async (client) => {
      const got = await boxProbe(client, pathOf(body), signal);
      // Masking may cover the image signature. Classify here so only the type and masked bytes reach pi.
      const mime = imageMimeType(got.head);
      return { readable: got.readable, writable: got.writable, mime, head: byteMask(values)(got.head).toString("base64") };
    }),
    "/read": (body, output, signal) => {
      const mask = byteMask(values);
      return inBox((client) => boxRead(client, pathOf(body), body.shown === true ? (data) => output(mask(data)) : output, signal));
    },
    "/write": (body, _output, signal) => inBox(async (client) => {
      if (typeof body.content !== "string") throw new Error("a write takes the file's content, text");
      await boxWrite(client, pathOf(body), Buffer.from(body.content, "utf8"), signal);
    }),
    "/exec": async (body, output, signal) => {
      if (typeof body.command !== "string") throw new Error("exec takes a command");
      const cwd = typeof body.cwd === "string" && body.cwd.startsWith("/") ? body.cwd : BOX_CWD;
      // A command that asks for keys gets them in its own process's environment in the sandbox, and the shell function
      // that runs it: resolved here, on the runner, before the sandbox is asked anything. A refusal runs nothing.
      const active = secrets?.tokenInBox ? AbortSignal.any([signal, secrets.tokenInBox]) : signal;
      const asked = await secretExec(body.command, secrets, active);
      if (asked && "refused" in asked) return (output(Buffer.from(`${shown(asked.refused)}\n`)), { exitCode: 2 });
      const command = (asked?.prelude ?? "") + (opts.command ? opts.command(body.command) : body.command);
      // The run's operator GitHub token, when it has one, in this command's environment alone (operator-github.ts).
      const env = github ? await github.commandEnv(asked?.env ?? {}) : asked?.env;
      const mask = commandMask(values);
      const emit = (data: Buffer, stream: "stdout" | "stderr") => output(mask(data, stream));
      const guard = grantGuard(asked);
      try {
        // Refuse a stale grant before acquiring a sandbox. Acquisition can itself outlive the grant.
        if (github && guard) (await until(guard(), active))();
        return await inBox(async (client) => {
          const start = (signal: AbortSignal) => boxExec(client, command, cwd, emit, signal, env, () => asked?.audit?.(env));
          return { exitCode: guard ? await guardedExec(guard, opts.claim, active, start) : await start(active) };
        });
      } catch (error) {
        if (error instanceof StaleGrant) {
          output(Buffer.from(`${shown(error.message)}\n`));
          return { exitCode: 2 };
        }
        if (!(error instanceof ProcessStartTimeout)) throw error;
        output(Buffer.from(`${error.message}\n`));
        return { exitCode: 124 };
      }
    },
  };
  // The pane's own keep: what it answers is where the file is in the sandbox (the path the model is told).
  if (keep) operations["/keep"] = async (body, _output, signal) => ({ path: await keep(pathOf(body), signal) });
  const bridge = createServer((req, res) => {
    if (req.method !== "POST" || !bearerIs(req.headers.authorization, token)) return void res.writeHead(req.method !== "POST" ? 405 : 401).end();
    const operation = operations[req.url ?? ""];
    if (!operation) return void res.writeHead(404).end();
    // Whatever it throws ends this request alone, never the runner.
    return void bridgeRequest(req, res, operation, shown).catch(() => res.destroy());
  });
  await new Promise<void>((resolve, reject) => bridge.once("error", reject).listen(0, LOOPBACK, () => resolve()));
  const url = `http://${LOOPBACK}:${(bridge.address() as AddressInfo).port}`;
  return {
    url,
    tokenFile,
    env: { [BRIDGE_ENV]: url, [BRIDGE_TOKEN_ENV]: tokenFile },
    close: () => new Promise<void>((resolve) => {
      bridge.closeAllConnections();
      bridge.close(() => resolve());
    }),
  };
}

/** One call of the bridge's: the request's JSON body, its answer streamed back as JSON lines (`{output}`, base64 bytes as
 *  they come, then `{done}` or `{failed, code?}`, a file's failure keeping Node's code), the sandbox busy and the pane in
 *  use until it ends; a client gone aborts it. */
async function bridgeRequest(req: IncomingMessage, res: ServerResponse, run: Operation, shown: (text: string) => string): Promise<void> {
  // The body's bytes whole before they are decoded, so a character split between two pieces stays itself. A client gone
  // before its body ends (a cancelled call, the bridge closed) ends the request here.
  const pieces: Buffer[] = [];
  try {
    for await (const chunk of req) pieces.push(chunk as Buffer);
  } catch {
    return void res.destroy();
  }
  const text = Buffer.concat(pieces).toString("utf8");
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
    if (body === null || typeof body !== "object" || Array.isArray(body)) throw new Error("not an object");
  } catch {
    return void res.writeHead(400).end("a JSON object");
  }
  const aborted = new AbortController();
  res.on("close", () => { if (!res.writableFinished) aborted.abort(new Error("the tool call's client went")); });
  res.writeHead(200, { "content-type": "application/x-ndjson" });
  // Each piece of output sent as it comes: a command's output is read as it runs.
  res.socket?.setNoDelay(true);
  const send = (value: unknown) => { if (!res.destroyed) res.write(`${JSON.stringify(value)}\n`); };
  try {
    send({ done: (await run(body, (data) => send({ output: data.toString("base64") }), aborted.signal)) ?? {} });
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    send({ failed: shown((error as Error)?.message ?? String(error)), ...(typeof code === "string" ? { code: shown(code) } : {}) });
  }
  res.end();
}
