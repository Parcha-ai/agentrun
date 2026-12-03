// Whether this process's log lines go over OTLP (otel/logs.ts), read from the environment alone: line-out.ts asks at
// the process's first log line and loads otel/logs.ts only when they do, so a process with logs off loads nothing of
// OpenTelemetry for them.

const TRUE = new Set(["1", "true", "yes", "on"]);

/** Whether `env` turns OTLP logs on: an endpoint for them is named (OTEL_EXPORTER_OTLP_LOGS_ENDPOINT, or the general
 *  OTEL_EXPORTER_OTLP_ENDPOINT, whose /v1/logs they go to), OTEL_LOGS_EXPORTER is not `none`, and OTEL_SDK_DISABLED is
 *  not true. A traces endpoint alone (OTEL_EXPORTER_OTLP_TRACES_ENDPOINT) is the traces'. */
export function logsOn(env: NodeJS.ProcessEnv): boolean {
  if (TRUE.has((env.OTEL_SDK_DISABLED ?? "").trim().toLowerCase())) return false;
  if ((env.OTEL_LOGS_EXPORTER ?? "").trim().toLowerCase() === "none") return false;
  return Boolean(env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim() || env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT?.trim());
}
