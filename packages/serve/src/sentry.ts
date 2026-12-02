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
import { cutShareIds } from "./otel/tracer.js";

/** The most a crash's exit waits for its issue to be sent, the client's start included. */
export const SENTRY_FLUSH_MS = 2_000;

/** A fault, as its issue is tagged. */
export interface Fault {
  readonly where: "request" | "mcp" | "crash" | "check";
  /** A crash: the issue's level is fatal, else error. */
  readonly fatal?: boolean;
  readonly tags?: Readonly<Record<string, string | undefined>>;
}

/** The `route` tag of a request's issue: its path less its query, each share's id in it masked (tracer.ts cutShareIds). */
export const routeTag = (path: string): string => cutShareIds(path.split("?")[0]!);

/** Whether `env` names a DSN Sentry issues go to. */
export const sentryOn = (env: NodeJS.ProcessEnv): boolean => Boolean(env.SENTRY_DSN?.trim() && otlpOfDsn(env.SENTRY_DSN));

type Client = import("@sentry/core").Client;
/** This process's client: undefined until its first fault, null when Sentry is off. */
let client: Promise<Client | undefined> | null | undefined;
/** What Sentry last answered a request of this process's: its status, "none" for a request that got no answer. */
let answered: number | "none" | undefined;

/** The service an issue is tagged with: OTEL_SERVICE_NAME, the name the traces and logs carry, else `agentrun`. */
const serviceOf = (env: NodeJS.ProcessEnv): string => env.OTEL_SERVICE_NAME?.trim() || "agentrun";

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
        const answer = await fetch(options.url, { method: "POST", body: request.body as BodyInit, signal: AbortSignal.timeout(SENTRY_FLUSH_MS) }).catch((error: unknown) => {
          answered = "none";
          throw error;
        });
        answered = answer.status;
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
 *  returns resolves with the issue's event id once it is handed to the client (undefined if the client could not
 *  start), never rejects. */
export function captureFault(error: unknown, fault: Fault): Promise<string | undefined> | undefined {
  try {
    const made = clientOf(process.env);
    if (!made) return undefined;
    const captured = made
      .then(async (sent) => {
        if (!sent) return;
        const core = await import("@sentry/core");
        const scope = new core.Scope();
        scope.setLevel(fault.fatal ? "fatal" : "error");
        const tags: Record<string, string> = { service: serviceOf(process.env), where: fault.where };
        for (const [name, value] of Object.entries(fault.tags ?? {})) if (value !== undefined) tags[name] = value;
        scope.setTags(tags);
        return sent.captureException(error, { mechanism: { type: `agentrun.${fault.where}`, handled: !fault.fatal } }, scope);
      })
      .catch(() => undefined);
    handing.add(captured);
    void captured.finally(() => handing.delete(captured));
    return captured;
  } catch {
    return undefined;
  }
}

/** The issues still being handed to the client (its start, then captureException): a flush waits for them first. */
const handing = new Set<Promise<string | undefined>>();

/** Resolves true once every issue captured so far is sent (one still being handed over included), or false `boundMs`
 *  from now; true at once when Sentry is off. Never rejects. */
export async function flushFaults(boundMs: number): Promise<boolean> {
  if (!client) return true;
  const started = Date.now();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), boundMs)));
  const handed = await Promise.race([Promise.all(handing).then(() => true), late]);
  clearTimeout(timer);
  if (!handed) return false;
  const sent = await client;
  return sent ? Promise.resolve(sent.flush(Math.max(0, boundMs - (Date.now() - started)))).catch(() => false) : true;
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

/** `agentrun-serve sentry-check`: one test issue, `message`, sent as a fault is (where=check) from this process's
 *  environment, and the line that says how it went. Code 0 once Sentry took it; 1 when Sentry refused it or gave no
 *  answer within SENTRY_FLUSH_MS; 2 when SENTRY_DSN names no DSN. The line names the event, the project, its host, the
 *  environment and the service, never the key. */
export async function sentryCheck(message: string): Promise<{ code: 0 | 1 | 2; line: string }> {
  const env = process.env;
  const dsn = env.SENTRY_DSN?.trim() ?? "";
  if (!otlpOfDsn(dsn)) return { code: 2, line: "agentrun-serve sentry-check: SENTRY_DSN names no DSN (https://<key>@<host>/<project>), so nothing was sent" };
  const url = new URL(dsn);
  const said = `project ${url.pathname.split("/").filter(Boolean).pop()} at ${url.host}, environment ${sentryEnvironment(env)}, service ${serviceOf(env)}`;
  const event = await captureFault(new Error(message), { where: "check" });
  await flushFaults(SENTRY_FLUSH_MS);
  if (typeof answered === "number" && answered >= 200 && answered < 300) return { code: 0, line: `agentrun-serve sentry-check: Sentry took event ${event} (${said})` };
  if (typeof answered === "number") return { code: 1, line: `agentrun-serve sentry-check: Sentry answered ${answered} to event ${event} (${said}): check the DSN's key and project` };
  return { code: 1, line: `agentrun-serve sentry-check: no answer from Sentry at ${url.host} within ${SENTRY_FLUSH_MS / 1000} s (${said})` };
}
