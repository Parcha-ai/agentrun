// Serve's faults as Sentry issues, on only when SENTRY_DSN names a DSN (otel/sentry-env.ts otlpOfDsn). A fault is what
// no one answered on purpose: a request's or an MCP call's error the server's log already prints with its stack
// (agents.ts logged), and a crash (the runner's last resort, runner/main.ts lastResort; the server's, crashExit). A run's
// own failure, a 4xx, and every answer the server gives on purpose are none.
//
// It is sent with @sentry/core alone (its ServerRuntimeClient, with no integration): no global handler, no
// instrumentation and no OpenTelemetry provider of its own, so the tracer and the logs (otel/) keep theirs. It loads at
// the first fault, only when on: off, nothing of Sentry is loaded and no listener is added. Each issue carries:
//  - `service`: OTEL_SERVICE_NAME, else `agentrun`, the same name the traces and logs carry;
//  - `where`: request, mcp or crash, and its route, method and request id, or its runner;
//  - the environment of sentryEnvironment, the one the traces and logs carry; its release, SENTRY_RELEASE, else
//    agentrun@<version>.
// Before it leaves, every string in it is cut by the runner's redactor and of every OTLP credential, the DSN's key among
// them (otel/tracer.ts cutOf over otelEnv). A crash waits for its issue to be sent at most SENTRY_FLUSH_MS before its exit;
// a Sentry that is down costs that wait and the issue, never the exit.
import { otelEnv, otlpOfDsn, sentryEnvironment } from "./otel/sentry-env.js";

/** The most a crash's exit waits for its issue to be sent, the client's start included. */
export const SENTRY_FLUSH_MS = 2_000;

/** A fault, as its issue is tagged. */
export interface Fault {
  readonly where: "request" | "mcp" | "crash";
  /** A crash: the issue's level is fatal, else error. */
  readonly fatal?: boolean;
  readonly tags?: Readonly<Record<string, string | undefined>>;
}

/** Whether `env` names a DSN Sentry issues go to. */
export const sentryOn = (env: NodeJS.ProcessEnv): boolean => Boolean(env.SENTRY_DSN?.trim() && otlpOfDsn(env.SENTRY_DSN));

type Client = import("@sentry/core").Client;
/** This process's client: undefined until its first fault, null when Sentry is off. */
let client: Promise<Client | undefined> | null | undefined;

/** The deepest an issue's strings are cut to; past it a value is left out. */
const CUT_DEPTH = 32;

async function made(env: NodeJS.ProcessEnv): Promise<Client | undefined> {
  const dsn = env.SENTRY_DSN!.trim();
  const [core, server, { cutOf, serveVersion }] = await Promise.all([import("@sentry/core"), import("@sentry/core/server"), import("./otel/tracer.js")]);
  const cut = cutOf(otelEnv(env));
  const cutAll = (value: unknown, depth = 0): unknown => {
    if (typeof value === "string") return cut(value);
    if (value === null || typeof value !== "object") return value;
    if (depth >= CUT_DEPTH) return undefined;
    if (Array.isArray(value)) return value.map((each) => cutAll(each, depth + 1));
    return Object.fromEntries(Object.entries(value).map(([key, each]) => [key, cutAll(each, depth + 1)]));
  };
  const sent = new server.ServerRuntimeClient({
    dsn,
    environment: sentryEnvironment(env),
    release: env.SENTRY_RELEASE?.trim() || `agentrun@${serveVersion()}`,
    platform: "node",
    runtime: { name: "node", version: process.version },
    integrations: [],
    maxBreadcrumbs: 0,
    sendClientReports: false,
    stackParser: core.createStackParser(server.nodeStackLineParser()),
    // Node's fetch, each request bounded: no transport module of Sentry's, and none of its http instrumentation.
    transport: (options) =>
      core.createTransport(options, async (request) => {
        const answer = await fetch(options.url, { method: "POST", body: request.body as BodyInit, signal: AbortSignal.timeout(SENTRY_FLUSH_MS) });
        return { statusCode: answer.status, headers: { "x-sentry-rate-limits": answer.headers.get("x-sentry-rate-limits"), "retry-after": answer.headers.get("retry-after") } };
      }),
    beforeSend: (event) => cutAll(event) as typeof event,
  });
  sent.init();
  return sent;
}

/** This process's client, made at its first ask when `env` names a DSN; null when Sentry is off. */
function clientOf(env: NodeJS.ProcessEnv): Promise<Client | undefined> | null {
  if (client === undefined) client = sentryOn(env) ? made(env).catch(() => undefined) : null;
  return client;
}

/** `error` as an issue (Fault), sent in the background; undefined at once when Sentry is off. Never throws: what it
 *  returns resolves once the issue is handed to the client, never rejects. */
export function captureFault(error: unknown, fault: Fault): Promise<void> | undefined {
  try {
    const made = clientOf(process.env);
    if (!made) return undefined;
    return made
      .then(async (sent) => {
        if (!sent) return;
        const core = await import("@sentry/core");
        const scope = new core.Scope();
        scope.setLevel(fault.fatal ? "fatal" : "error");
        const tags: Record<string, string> = { service: process.env.OTEL_SERVICE_NAME?.trim() || "agentrun", where: fault.where };
        for (const [name, value] of Object.entries(fault.tags ?? {})) if (value !== undefined) tags[name] = value;
        scope.setTags(tags);
        sent.captureException(error, { mechanism: { type: `agentrun.${fault.where}`, handled: !fault.fatal } }, scope);
      })
      .catch(() => undefined);
  } catch {
    return undefined;
  }
}

/** Resolves true once every issue handed over is sent, or false `boundMs` from now; true at once when Sentry is off. */
export async function flushFaults(boundMs: number): Promise<boolean> {
  const sent = await client;
  return sent ? Promise.resolve(sent.flush(boundMs)).catch(() => false) : true;
}

/** A crash (`reason`, `tags`) as a fatal issue, sent within SENTRY_FLUSH_MS (its client's start included): resolves
 *  once it is sent or the bound passes, never rejects. Undefined at once when Sentry is off: the caller exits at once. */
export function captureCrash(reason: unknown, tags: Readonly<Record<string, string | undefined>> = {}): Promise<void> | undefined {
  const started = Date.now();
  const captured = captureFault(reason, { where: "crash", fatal: true, tags });
  if (!captured) return undefined;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<void>((resolve) => (timer = setTimeout(resolve, SENTRY_FLUSH_MS)));
  const sent = captured.then(() => flushFaults(Math.max(0, SENTRY_FLUSH_MS - (Date.now() - started)))).then(() => undefined, () => undefined);
  return Promise.race([sent, late]).finally(() => clearTimeout(timer));
}

/** The server process's last resort, installed only when Sentry is on (cli.ts): an error nothing handled is said with
 *  its stack on stderr, as Node says one, reported (captureCrash), and the process exits 1. A second one while the
 *  first is reported is said too, and waits for the same exit. */
export function crashExit(write: (line: string) => void, exit: (code: number) => void): (reason: unknown) => void {
  let reporting = false;
  return (reason) => {
    const said = reason instanceof Error ? (reason.stack ?? `${reason.name}: ${reason.message}`) : String(reason);
    write(`agentrun-serve: an error nothing handled, so the server exits: ${said}\n`);
    if (reporting) return;
    const reported = captureCrash(reason, { process: "server" });
    if (!reported) return exit(1);
    reporting = true;
    void reported.finally(() => exit(1));
  };
}
