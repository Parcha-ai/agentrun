// A runner in remote mode: its environment names the server's runner API (AGENTRUN_RUNNER_SERVER_URL), and it reaches
// the store through that API alone (runner-port.ts RemoteRunnerPort), holding the runner key (AGENTRUN_RUNNER_KEY) and the
// server's pin (AGENTRUN_RUNNER_SERVER_PIN). It holds no store URL, no seal key and no Archil key: one handed to it anyway
// refuses its start, in words, so a mixed configuration is a loud failure and never a silent leak of every tenant's data.
import { RunnerApiRefused } from "../runner-api/auth.js";
import { RUNNER_KEY_ENV, RUNNER_SERVER_PIN_ENV, RUNNER_SERVER_URL_ENV } from "../runner-api/names.js";
import { pinOf } from "../runner-api/tls.js";
import { secret } from "../secrets.js";

/** The secrets a runner in remote mode must not be handed: each one opens every tenant's data or disks. */
export const REMOTE_REFUSED: readonly string[] = ["AGENTRUN_STORE_URL", "AGENTRUN_SEAL_KEY", "ARCHIL_API_KEY"];

/** A runner's remote mode, from its environment and its secrets. */
export interface RemoteMode {
  readonly url: URL;
  readonly key: string;
  readonly pin: string;
}

/** Remote mode from `env` (and the secrets this process was handed, read by name: `secretOf`), or undefined when `env`
 *  names no server URL (the runner reaches the store itself). Refused in words (RunnerApiRefused) when it names one and
 *  any of REMOTE_REFUSED is set, or the URL is not https, or the key or the pin is missing. */
export function remoteModeOf(env: NodeJS.ProcessEnv, secretOf: (name: string) => string | undefined = secret): RemoteMode | undefined {
  const given = env[RUNNER_SERVER_URL_ENV]?.trim();
  if (!given) return undefined;
  const held = REMOTE_REFUSED.filter((name) => secretOf(name) !== undefined || env[name] !== undefined);
  if (held.length > 0) {
    throw new RunnerApiRefused(`${RUNNER_SERVER_URL_ENV} is set, so this runner reaches the store only through the server's runner API, and it was also handed ${held.join(", ")}: a runner in remote mode holds no store URL, seal key or Archil key. Stop handing ${held.length === 1 ? "it" : "them"} to the runner, or unset ${RUNNER_SERVER_URL_ENV}.`);
  }
  const url = URL.parse(given);
  if (!url || url.protocol !== "https:" || url.username || url.password || (url.pathname !== "/" && url.pathname !== "")) {
    throw new RunnerApiRefused(`${RUNNER_SERVER_URL_ENV} is not https://<host>:<port> (the server's runner API, TLS only, with no path or credentials)`);
  }
  const key = secretOf(RUNNER_KEY_ENV) ?? env[RUNNER_KEY_ENV];
  if (!key || key.length < 32) throw new RunnerApiRefused(`${RUNNER_KEY_ENV} is ${key ? "shorter than 32 characters" : "not set"}: a runner in remote mode proves itself to the server's runner API with its runner key (32 random bytes, base64 or hex)`);
  return { url, key, pin: pinOf(env[RUNNER_SERVER_PIN_ENV], RUNNER_SERVER_PIN_ENV) };
}
