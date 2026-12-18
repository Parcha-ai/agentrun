// Serve's log lines as OpenTelemetry log records, exported over OTLP beside the traces (tracer.ts): to the same
// collector, with the same headers, endpoint rule and resource, on only when logsOn (logs-on.ts) says so. line-out.ts
// hands this module every line its caller says is a log line (outLine, errLine, at the caller's level), and loads it at
// the process's first such line only when logs are on: off, nothing of OpenTelemetry is loaded for them.
//
// A line is one record (logRecordOf):
//  - its body is the whole line, cut first by the runner's redactor over the process's environment and of every OTLP
//    header value (tracer.ts cutOf), so a record holds no key the line quoted;
//  - a line in print.ts's format (logLine: `at=<ISO> event=<name> key=value ...`, after a prefix such as a runner's
//    `agentrun-serve runner: `) gives the record its time, its event name, and each field as an attribute under
//    `agentrun.` (a quoted value unquoted; a measure, such as held_ms, as a number: MEASURE); a line in words alone is its
//    body, at the time it was written;
//  - a line with a run (its caller's, else its own `run=`) is in the run's trace: its trace id is the run's (traceIdOf), as every span of the run
//    has, and its span id one made of the run's id that names no span (a record carries a trace id only beside a valid
//    span id; Sentry and other backends find a run's logs by its trace id);
//  - its level is its caller's (LogLevel), never its stream's: a runner writes its log to stderr. A line in print.ts's
//    format that says a higher level in its own `level` field (warn or error: print.ts logLine) is at that one, so a
//    caller that writes every line at one level (the server's log, outLine's info) still ships its trouble as such; a
//    line's level never lowers its caller's.
// A second endpoint (logs-on.ts SECOND_LOGS_ENDPOINT, secondLogsExporterConfig) takes every record as well, with no header:
// an operator's own collector beside the backend above, which keeps its records, its headers and the traces. The OTLP
// exporter sends the process's OTEL_EXPORTER_OTLP_HEADERS and OTEL_EXPORTER_OTLP_LOGS_HEADERS to every endpoint whatever
// it is given, so the second endpoint is off while either is set. Each endpoint is said and refused on its own.
// The batch processor sends in the background: a line never waits on an export. An export that fails or throws is a line
// on stderr (tracer.ts safeExporter, through console.warn and never back through line-out.ts), at most one a minute, and
// its records are dropped. The process's close flushes what is batched within its bound (line-out.ts flushLines,
// flushLogRecords); a process that ends at once (a fatal error's exit) loses what its batch held.
import { createHash } from "node:crypto";
import type { LogRecordExporter } from "@opentelemetry/sdk-logs";
import { keyBase } from "@parcha/agentrun-computer";
import { firstLogsEndpointSet, logsOn, SECOND_LOGS_ENDPOINT } from "./logs-on.js";
import { cutOf, type ExportWords, FLUSH_MS, otelResource, type OtlpConfig, otlpConfig, safeExporter, saidOf, serveVersion, shownEndpoint, traceIdOf } from "./tracer.js";

export { logsOn };

/** A log line's level, as its caller says it (line-out.ts outLine, errLine). */
export type LogLevel = "info" | "warn" | "error";

/** Each level's severity, as the OpenTelemetry log data model numbers and names it. */
const SEVERITY: Readonly<Record<LogLevel, readonly [number, string]>> = Object.freeze({ info: [9, "INFO"], warn: [13, "WARN"], error: [17, "ERROR"] });

/** The level a line is at: its caller's, or the line's own `level` field when that names a higher one. */
const levelOf = (caller: LogLevel, said: string | undefined): LogLevel =>
  said !== undefined && Object.hasOwn(SEVERITY, said) && SEVERITY[said as LogLevel][0] > SEVERITY[caller][0] ? (said as LogLevel) : caller;

const LOG_WORDS: ExportWords = { what: "log", items: "records" };

/** The logs exporter's settings (tracer.ts otlpConfig): OTEL_EXPORTER_OTLP_LOGS_ENDPOINT as given, else the general
 *  endpoint's /v1/logs; the logs headers over the general ones; the rule of a URL a key goes to. */
export const logsExporterConfig = (env: NodeJS.ProcessEnv): OtlpConfig => otlpConfig(env, "logs");

/** The second endpoint's settings: SECOND_LOGS_ENDPOINT's /v1/logs, under the same rule of a URL a key goes to (http or
 *  https, no user, password, query or fragment), with no header: the OTEL_ headers are the first endpoint's. Undefined
 *  when it is unset; throws in words on a value the rule refuses. */
export function secondLogsExporterConfig(env: NodeJS.ProcessEnv): OtlpConfig | undefined {
  const value = env[SECOND_LOGS_ENDPOINT]?.trim();
  if (!value) return undefined;
  return { url: `${keyBase(value, SECOND_LOGS_ENDPOINT, ["http:", "https:"])}/v1/logs`, headers: {} };
}

/** The header variables the OTLP exporter reads from the process's own environment and sends to every endpoint, beside
 *  the headers it is given (@opentelemetry/otlp-exporter-base reads them for each exporter it makes). */
const ENV_HEADERS = ["OTEL_EXPORTER_OTLP_HEADERS", "OTEL_EXPORTER_OTLP_LOGS_HEADERS"] as const;

/** A line as a record (logRecordOf). */
export interface LineRecord {
  body: string;
  eventName?: string;
  /** Milliseconds since the epoch: the line's `at`, else when it was written. */
  timestamp: number;
  severityNumber: number;
  severityText: string;
  attributes: Record<string, string | number>;
  /** The run the line is of (its caller's, else its `run` field), whose trace it is in. */
  run?: string;
}

/** A line's `at` and `event`, wherever its format (print.ts logLine) starts: after a prefix, or at the start. */
const LOG_LINE = /(?:^|\s)at=(\S+) event=(\S+)/;
/** Each field after them: a key, and its value bare or quoted (print.ts value: a quoted one holds no quote). */
const FIELD = /\s([^\s="]+)=("[^"]*"|[^\s"]*)/g;
/** A field that measures something, by its unit: a number in its record, so a backend can chart it and alert on it. Every
 *  other field stays text (a status, an id made of digits), as a query on it expects. */
const MEASURE = /^(?:.+_)?(?:ms|mib|pct|in_flight)$|^shed_/;
const DECIMAL = /^-?\d+(?:\.\d+)?$/;

/** `line` as a log record at `level`, or at the line's own `level` field when that is higher, written at `writtenAt` (see
 *  the module's comment). `ofRun`: the run its caller says
 *  it is of, for a line in words (a runner's lost claim or error) or a line a run wrote: its record is then in that run's
 *  trace, with `agentrun.run`, whatever `run` field the line holds. A line with no caller's run is the run its own field
 *  names. */
export function logRecordOf(line: string, level: LogLevel, writtenAt: number = Date.now(), ofRun?: string): LineRecord {
  const found = LOG_LINE.exec(line);
  if (!found) {
    const [severityNumber, severityText] = SEVERITY[level];
    return { body: line, timestamp: writtenAt, severityNumber, severityText, attributes: ofRun ? { "agentrun.run": ofRun } : {}, ...(ofRun ? { run: ofRun } : {}) };
  }
  const fields: Record<string, string> = {};
  for (const [, key, value] of line.slice(found.index + found[0].length).matchAll(FIELD)) fields[key!] = value!.startsWith('"') ? value!.slice(1, -1) : value!;
  if (ofRun) fields.run = ofRun;
  const attributes = Object.fromEntries(Object.entries(fields).map(([key, value]) => [`agentrun.${key}`, MEASURE.test(key) && DECIMAL.test(value) ? Number(value) : value]));
  const [severityNumber, severityText] = SEVERITY[levelOf(level, fields.level)];
  const at = Date.parse(found[1]!);
  const run = fields.run;
  return { body: line, eventName: found[2]!, timestamp: Number.isFinite(at) ? at : writtenAt, severityNumber, severityText, attributes, ...(run ? { run } : {}) };
}

/** A span id made of `run`'s id: the same for each of the run's lines, never a span's (a record's trace id needs one). */
const spanIdOf = (run: string): string => createHash("sha256").update(`agentrun-run-log:${run}`).digest("hex").slice(0, 16);

/** This process's log records: each line a record, sent in the background. */
export interface LogShipper {
  /** `line`, written at `writtenAt`, as a record at `level`. Never throws, never waits. */
  ship(line: string, level: LogLevel, writtenAt: number, run?: string): void;
  /** Resolves true once every record shipped so far is sent (or its export failed), or false `boundMs` from now. */
  flush(boundMs: number): Promise<boolean>;
  /** Watches the record of `line` (shipped after this, or before it with no export answered yet): `taken` says whether
   *  an export that carried it was taken by a collector since. A record a queue dropped (one past its room) or whose
   *  export failed is never taken, though flush answers true. `stop` ends the watch; each watch is its own. */
  watch(line: string): { taken(): boolean; stop(): void };
}

/** For tests: the exporter in place of the first endpoint's OTLP exporter, and where the `[otel]` lines go. */
export interface LogsTest {
  readonly exporter?: LogRecordExporter;
  readonly log?: (line: string) => void;
}

/** The log records of a process whose environment is `env`, or undefined when every endpoint it names is refused or the
 *  SDK does not start (each said once, as `[otel] logs are off: ...`, with ` at <variable>` when it names both endpoints).
 *  Called once per process (line-out.ts), when logsOn. `own`: the environment the OTLP exporter reads its headers from,
 *  the process's. */
export async function otlpLogs(env: NodeJS.ProcessEnv, test?: LogsTest, own: NodeJS.ProcessEnv = process.env): Promise<LogShipper | undefined> {
  const log = saidOf(env, test?.log);
  const first = firstLogsEndpointSet(env);
  const second = Boolean(env[SECOND_LOGS_ENDPOINT]?.trim());
  const off = (name: string, why: string) => log(`[otel] logs are off${first && second ? ` at ${name}` : ""}: ${why}`);
  const configs: OtlpConfig[] = [];
  if (first) {
    try {
      configs.push(logsExporterConfig(env));
    } catch (error) {
      // Refused by the rule of a URL a key goes to: no exporter is built on it and nothing is sent.
      off(env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT?.trim() ? "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT" : "OTEL_EXPORTER_OTLP_ENDPOINT", (error as Error).message);
    }
  }
  if (second) {
    // Named, never shown: a header's value may be a key.
    const headers = ENV_HEADERS.filter((name) => own[name]?.trim());
    if (headers.length > 0) off(SECOND_LOGS_ENDPOINT, `it takes no header, and ${headers.join(" and ")} ${headers.length === 1 ? "is" : "are"} set (the OTLP exporter sends the environment's headers to every endpoint)`);
    else {
      try {
        configs.push(secondLogsExporterConfig(env)!);
      } catch (error) {
        off(SECOND_LOGS_ENDPOINT, (error as Error).message);
      }
    }
  }
  if (configs.length === 0) return undefined;
  try {
    const [api, sdk, resources] = await Promise.all([import("@opentelemetry/api"), import("@opentelemetry/sdk-logs"), import("@opentelemetry/resources")]);
    const wheres = configs.map((config) => shownEndpoint(config.url));
    // Each body watched (watch): its watches, each whether an export that carried it was taken since it began.
    const watched = new Map<string, Set<{ taken: boolean }>>();
    const processors = await Promise.all(
      configs.map(async (config, at) => {
        const exporter = safeExporter((at === 0 ? test?.exporter : undefined) ?? new (await import("@opentelemetry/exporter-logs-otlp-http")).OTLPLogExporter(config), log, wheres[at]!, Date.now, LOG_WORDS);
        const taken: LogRecordExporter = {
          export: (records, done) =>
            exporter.export(records, (result) => {
              if (result.code === 0 && watched.size > 0) for (const record of records) for (const each of watched.get(String(record.body)) ?? []) each.taken = true;
              done(result);
            }),
          shutdown: () => exporter.shutdown(),
          forceFlush: () => exporter.forceFlush?.() ?? Promise.resolve(),
        };
        return new sdk.BatchLogRecordProcessor({ exporter: taken });
      }),
    );
    const provider = new sdk.LoggerProvider({ resource: otelResource(env, resources), processors });
    const logger = provider.getLogger("agentrun", serveVersion());
    const cut = cutOf(env);
    const flush = async (boundMs: number): Promise<boolean> => {
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), boundMs)));
      try {
        return await Promise.race([provider.forceFlush().then(() => true, () => true), late]);
      } finally {
        clearTimeout(timer);
      }
    };
    // A process that ends by running out of work (no close, no exit call) flushes once first.
    process.once("beforeExit", () => void flush(FLUSH_MS));
    for (const where of wheres) log(`[otel] logs are on: records export to ${where}`);
    return {
      flush,
      watch: (line) => {
        const body = cut(line);
        const watch = { taken: false };
        const watches = watched.get(body) ?? new Set();
        watched.set(body, watches.add(watch));
        return {
          taken: () => watch.taken,
          stop: () => {
            watches.delete(watch);
            if (watches.size === 0 && watched.get(body) === watches) watched.delete(body);
          },
        };
      },
      ship: (line, level, writtenAt, run) => {
        try {
          const record = logRecordOf(cut(line), level, writtenAt, run);
          logger.emit({
            body: record.body,
            timestamp: record.timestamp,
            severityNumber: record.severityNumber,
            severityText: record.severityText,
            attributes: record.attributes,
            ...(record.eventName ? { eventName: record.eventName } : {}),
            ...(record.run ? { context: api.trace.setSpanContext(api.ROOT_CONTEXT, { traceId: traceIdOf(record.run), spanId: spanIdOf(record.run), traceFlags: api.TraceFlags.SAMPLED }) } : {}),
          });
        } catch {
          // A record that fails is never its line's failure, nor the process's.
        }
      },
    };
  } catch (error) {
    log(`[otel] logs are off: the OpenTelemetry SDK did not start: ${(error as Error)?.message ?? error}`);
    return undefined;
  }
}
