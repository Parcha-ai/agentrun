// The variables of its runner's environment a run's process is started with (run-child-host.ts childEnv): an allowlist,
// not the runner's whole environment less its secrets. A platform puts its own variables in every container (Northflank's
// NF_*, Kubernetes' KUBERNETES_* and each service's link variables, a workload identity's GOOGLE_APPLICATION_CREDENTIALS)
// and an operator may set any other; none of those is agentrun's, so none reaches the code a run executes. What does is
// what agentrun and what it starts read: its own settings (AGENTRUN_*, AGENT_MODEL*, FAUX_*) and pi's (PI_*), the computer providers' settings
// and the variables their children read (@parcha/agentrun-computer's lists), the process's own (the locale, the home,
// the temp folder, the proxy, the CA bundle), and the settings run-side code reads by name (RUN_SETTINGS). The secrets cut
// (secrets.ts withoutSecrets) still applies after it. run-env-names.test.mjs holds that every variable the packages'
// sources read by name is here, or named there as the runner's alone.
import { ADB_ENV_NAMES, CHROME_ENV_NAMES, DOCKER_ENV_NAMES, PROVIDERS } from "@parcha/agentrun-computer";

/** Name families that are agentrun's own: its settings, its model's, its fakes' switches (FAUX_*: the faux model's, browser's
 *  and tools' a test sets for the run it starts), pi's (PI_*: the harness a run's process loads, and its browser), and the
 *  locale's categories. */
export const RUN_ENV_PREFIXES: readonly string[] = ["AGENTRUN_", "AGENT_MODEL", "FAUX_", "PI_", "LC_"];

/** Settings run-side code reads by name that are not in a family or a provider's list: a harness's or a tool's, Node's
 *  own, a model gateway's address. Each is a setting, not a key: a key a run needs comes on its pipe (fd 3). */
export const RUN_SETTINGS: readonly string[] = [
  // The process, Node and the network it reaches.
  "USER", "LOGNAME", "SHELL", "TERM", "COLORTERM", "NODE_OPTIONS", "NODE_ENV", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR", "DO_NOT_TRACK",
  // node --test's own mark: a harness's stand-in CLI runs only under it (run-adapters-claude-agent adapter.ts standInAllowed).
  "NODE_TEST_CONTEXT",
  "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME",
  // Model routes and gateways.
  "ANTHROPIC_BASE_URL", "OPENAI_BASE_URL", "OLLAMA_HOST", "OLLAMA_CONTEXT_LENGTH", "AGENT_THINKING", "TYPESAFE_BASE_URL",
  // pi-ai's providers' settings a run's model reads beside its key (Vertex's project and region, Cloudflare's gateway, a
  // federation rule): run-env-names.test.mjs holds that every name their auth asks for is here or a secret.
  "GOOGLE_CLOUD_PROJECT", "GCLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION", "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_GATEWAY_ID", "ANTHROPIC_FEDERATION_RULE_ID",
  // The harnesses' own settings and homes.
  "CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR", "CLAUDE_AGENT_SDK_VERSION", "CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH", "CLAUDE_STREAM_IDLE_TIMEOUT_MS",
  "BASH_DEFAULT_TIMEOUT_MS", "BASH_MAX_TIMEOUT_MS", "MAX_MCP_OUTPUT_TOKENS", "CODEX_BIN", "CODEX_HOME", "COPILOT_HOME", "CURSOR_CONFIG_DIR", "OPENCODE_BIN", "OPENCODE_DB",
  // The browser's.
  "CHROME_PATH", "STAGEHAND_EXTENSION_DIRECTORY_PATH",
  // Computer providers' own endpoints, read in their code rather than declared (e2b.ts, modal.ts).
  "E2B_SANDBOX_URL", "MODAL_SERVER_URL",
  // Where this server is reached from a computer (dial-relay.ts).
  "RENDER_EXTERNAL_URL",
];

/** Every name a run's process gets when its runner has it: RUN_SETTINGS, the computer providers' keys' and host
 *  variables' names (a key among them is cut by withoutSecrets all the same), and the variables the docker CLI, Chrome and
 *  adb a run's computer starts read. */
export const RUN_ENV_NAMES: ReadonlySet<string> = new Set([
  ...RUN_SETTINGS,
  ...DOCKER_ENV_NAMES, ...CHROME_ENV_NAMES, ...ADB_ENV_NAMES,
  ...PROVIDERS.flatMap((entry) => [...entry.keys.map((key) => key.name), ...(entry.hostEnv ?? [])]),
]);

/** A Kubernetes service's link variables (<SERVICE>_SERVICE_HOST, _SERVICE_PORT[_NAME], _PORT_<n>_<PROTO>[_ADDR|_PORT|
 *  _PROTO], and <SERVICE>_PORT holding a tcp:// address): the platform's, even where a service's name makes them look
 *  like agentrun's (a service named agentrun-server gives AGENTRUN_SERVER_SERVICE_HOST). */
const SERVICE_LINK = /_SERVICE_HOST$|_SERVICE_PORT(_[A-Z0-9_]+)?$|_PORT_\d+_(TCP|UDP|SCTP)(_ADDR|_PORT|_PROTO)?$/;
const LINK_ADDRESS = /^(tcp|udp|sctp):\/\//;

/** Whether variable `name` (holding `value`) is one a run's process is started with. */
export function forRun(name: string, value: string | undefined): boolean {
  if (SERVICE_LINK.test(name) || (name.endsWith("_PORT") && LINK_ADDRESS.test(value ?? ""))) return false;
  return RUN_ENV_NAMES.has(name) || RUN_ENV_PREFIXES.some((prefix) => name.startsWith(prefix));
}
