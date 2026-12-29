// The trusted claim supplies the identity and result check. Like the fetch budget's run id, the symbol
// follows a tool environment through object spreads and stays out of JSON and child process variables.
import type { JudgeConfig } from "@parcha/agentrun-web";
import { fetchRunOf } from "./fetch-budget.js";
import { guardResult, type ResultGuardAsk, type ResultGuardDeps, type ResultGuardMode } from "./result-guard.js";

export type WebResult = Pick<ResultGuardAsk, "agentId" | "labels"> & { check: NonNullable<ResultGuardDeps["check"]>; redact?: (text: string) => string };
const WEB_RESULT = Symbol.for("agentrun.web.result");

export function withWebResult(env: NodeJS.ProcessEnv, result: WebResult): void {
  Object.defineProperty(env, WEB_RESULT, { value: result, enumerable: true });
}

// Preserve the structured location across the relay's argument bound. HTTP paths are URL-encoded.
export const WEB_LOCATION_CHARS = 4_000;
function locationOf(url: string) {
  const target = URL.parse(url);
  if (target?.protocol !== "http:" && target?.protocol !== "https:") return {};
  const host = target.host;
  const room = WEB_LOCATION_CHARS - JSON.stringify({ host, path: "" }).length;
  return room > 0 ? { host, path: target.pathname.slice(0, room) } : {};
}

export function webResultOf(env: NodeJS.ProcessEnv, mode: ResultGuardMode, log: (line: string) => void): JudgeConfig["checkResult"] {
  const runId = fetchRunOf(env);
  const host = (env as { [WEB_RESULT]?: WebResult })[WEB_RESULT];
  if (!runId || !host || mode === "off") return undefined;
  const { agentId, labels, check } = host;
  return async ({ tool, url, text, signal }) => {
    if (tool === "web_search" && host.redact) text = host.redact(text);
    const result = await guardResult(
      { surface: "web", tool, arguments: locationOf(url), text, runId, agentId, labels },
      { mode, check, log, signal },
    );
    if (result.action === "withhold") return { withheld: result.text, ...(result.retryable ? { retryable: true as const } : {}) };
    return undefined;
  };
}
