// The variables of its runner's environment a run's process is started with (run-child-host.ts childEnv): a list of
// names, each written out. Not the runner's whole environment less its secrets, and no prefix: a platform puts its own
// variables in every container (Northflank's NF_*, Kubernetes' KUBERNETES_* and each service's link variables, a workload
// identity's GOOGLE_APPLICATION_CREDENTIALS), an operator may set any other, a deployment may name its own settings under
// agentrun's prefix, and a host's shell holds pointers to its credentials (an ssh agent's socket, GnuPG's home, a cloud
// CLI's config, docker's config and daemon, the session bus). None of those is a run's, so none reaches the code a run
// executes. No name here is a secret's: a run's keys come on its pipe (fd 3).
//
// run-env-names.test.mjs holds the list to the code: every name the code a run's process loads reads by name is here, a
// secret, or named there as no run's, with why; every name here is read by that code, or by the package named beside it
// (PACKAGE_SETTINGS); none is a secret's, key-shaped, or a service link's.
//
// A faux run (its runner started with a test's faux model, AGENTRUN_SERVE_FAUX) passes one family too: the names a test's
// faux modules read in the run's process (AGENTRUN_TEST_*, AGENTRUN_FAUX_*, FAUX_*), none key-shaped. A runner with no faux model, as every
// deployment's, passes none of them.
//
// Open: CODEX_HOME, CLAUDE_CONFIG_DIR and PI_CODING_AGENT_DIR, where set, point a harness at the runner's own home for
// it, which every run of that runner then shares.

// And a run's environment as the runner hands its loops (runEnv): this process's, less the runner's own secrets
// (RUNNER_ONLY). Apart from runner/main.ts, which re-exports it, so a run's own process (run-child-deps.ts) reads it
// without loading the runner's module. Written for AgentRun.

import { bindJev, hostedJev, OPERATOR_KEY } from "../jev-operator.js";
import { COMPOSIO_KEY_ENV } from "../composio-made.js";
import { SECRET_NAMES, secret } from "../secrets.js";
import { SEAL_KEY_ENV } from "../tool-keys.js";
import { LAUNCH_HOOK_SECRET_ENV } from "../trigger-launch-hook.js";
import { EMAIL_HOOK_SECRET_ENV } from "../email-hook.js";
import { WEBHOOK_SECRET_ENV } from "../webhooks.js";
import { RELAY_SIGNING_KEY_ENV } from "../live-reach.js";
import { SECOND_LOGS_ENDPOINT } from "../otel/logs-on.js";
import { keyShaped } from "../secret-name.js";

/** The process's own, read by Node, the C library, OpenSSL and the programs a run starts: where programs, the home and
 *  the temp folder are, the time zone, who the user is, the terminal, Node's options and CA bundle, the proxy. Node's
 *  NODE_USE_ENV_PROXY and NODE_USE_SYSTEM_CA pass: a run's fetch goes through the proxy and trusts the system's CAs only
 *  by them (a run's process sets no proxy of its own). NODE_PATH does not: it names folders Node loads code from. */
export const PROCESS_ENV: readonly string[] = [
  "PATH", "HOME", "TMPDIR", "TZ", "USER", "LOGNAME", "SHELL", "TERM", "COLORTERM",
  "NODE_OPTIONS", "NODE_ENV", "NODE_EXTRA_CA_CERTS", "NODE_USE_ENV_PROXY", "NODE_USE_SYSTEM_CA", "SSL_CERT_FILE", "SSL_CERT_DIR",
  "DO_NOT_TRACK",
  // node --test's own mark: a harness's stand-in CLI runs only under it (run-adapters-claude-agent adapter.ts standInAllowed).
  "NODE_TEST_CONTEXT",
  "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
  // perl's startup variables: the subreaper shim keeps them from itself and gives them back to the run's program as the
  // runner had them (subreaper.ts PERL_STARTUP_ENV).
  "PERL5OPT", "PERL5LIB", "PERLLIB", "PERL_UNICODE", "PERL_SIGNALS",
];

/** The locale: LANG, LANGUAGE and POSIX's and glibc's LC_ categories, each by name. */
export const LOCALE_ENV: readonly string[] = [
  "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "LC_COLLATE", "LC_MESSAGES", "LC_NUMERIC", "LC_TIME", "LC_MONETARY", "LC_PAPER",
  "LC_NAME", "LC_ADDRESS", "LC_TELEPHONE", "LC_MEASUREMENT", "LC_IDENTIFICATION",
];

/** agentrun's own settings that the code a run's process loads reads, each by name. */
export const AGENTRUN_ENV: readonly string[] = [
  "AGENTRUN_1PASSWORD_FAKE", "AGENTRUN_ABSORBED_PROVIDERS", "AGENTRUN_API_ONLY", "AGENTRUN_API_ONLY_MCP_ORIGINS",
  "AGENTRUN_API_ONLY_WORKSPACE_MCP_PUBLIC_HTTPS",
  // The server's Archil settings (archil-settings.ts ARCHIL_SETTINGS_ENV): a run's process picks its folder's mode from
  // them, as its runner does.
  "AGENTRUN_ARCHIL_IMAGE", "AGENTRUN_ARCHIL_PLACEMENT", "AGENTRUN_ARCHIL_REGION", "AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_COMPUTER_ARCHIL_REGION",
  "AGENTRUN_ATTACH_EGRESS", "AGENTRUN_BAKED_HARNESSES",
  "AGENTRUN_BOXES", "AGENTRUN_BOX_ALLOW", "AGENTRUN_BOX_CPUS", "AGENTRUN_BOX_MAX_TUNNELS", "AGENTRUN_BOX_MEMORY",
  "AGENTRUN_BOX_PIDS", "AGENTRUN_BROWSER_PERSON_WAIT_MIN", "AGENTRUN_CLAUDE_AGENT_EXECUTABLE",
  "AGENTRUN_CLAUDE_AGENT_STANDIN", "AGENTRUN_CLAUDE_CODE_LOGIN", "AGENTRUN_CODEX_STANDIN",
  "AGENTRUN_CURSOR_MAX_TOOL_CALLS", "AGENTRUN_CURSOR_MAX_TURNS", "AGENTRUN_CUT_CACHE_MB", "AGENTRUN_DIAL_HANDOVER",
  "AGENTRUN_DOCKER_HOST_ADDRESSES", "AGENTRUN_DOCKER_IMAGE", "AGENTRUN_DOCKER_IMAGES", "AGENTRUN_E2B_TEMPLATE", "AGENTRUN_EXISTING_COMPUTER_TOKENS",
  "AGENTRUN_FREE_MODEL_REQUESTS",
  "AGENTRUN_HARNESS_MODULES", "AGENTRUN_HARNESS_RECIPES", "AGENTRUN_HARNESS_TABLE", "AGENTRUN_INSTALLED_COMMAND",
  "AGENTRUN_IN_IMAGE", "AGENTRUN_LAUNCH_HOOK_URL", "AGENTRUN_LEARNING_ROUND_WAIT_MS", "AGENTRUN_LOG", "AGENTRUN_LOGIN_EGRESS",
  "AGENTRUN_MAX_RUNS", "AGENTRUN_MCP_ALLOW_LOOPBACK", "AGENTRUN_MCP_REPOSITORY_READ", "AGENTRUN_MIN_FREE_MB", "AGENTRUN_MODEL_GATEWAY_SAVED",
  "AGENTRUN_MODEL_PROXY_PEER_CHECK", "AGENTRUN_NO_COST_WORDS", "AGENTRUN_NPX_PACKAGE", "AGENTRUN_OPENCODE_STANDIN",
  "AGENTRUN_PAGE_GUARD", "AGENTRUN_PAGE_GUARD_THRESHOLD", "AGENTRUN_RESULT_GUARD", "AGENTRUN_WEB_RESULT_GUARD",
  "AGENTRUN_OPENROUTER_ATTRIBUTION", "AGENTRUN_OPENROUTER_DATA", "AGENTRUN_PRIVATE_HOSTS", "AGENTRUN_PROCESS_CONFINEMENT", "AGENTRUN_PUBLIC_URL", "AGENTRUN_REQUEST_METADATA",
  "AGENTRUN_RUNNER_HOSTS", "AGENTRUN_RUNNER_LIVE_BIND", "AGENTRUN_RUNNER_LIVE_HOST", "AGENTRUN_RUN_KEYS", "AGENTRUN_RUN_TEAMS", "AGENTRUN_RUN_WAKES",
  "AGENTRUN_SCRIPT_JAIL", "AGENTRUN_SCRIPT_JAIL_PATH", "AGENTRUN_SERVE_CODEX_STANDIN", "AGENTRUN_SERVE_DATA",
  "AGENTRUN_SERVE_DEFAULT_MODEL", "AGENTRUN_SERVE_DOCUMENTS", "AGENTRUN_SERVE_FAUX", "AGENTRUN_SERVE_FAUX_BROWSER",
  "AGENTRUN_SERVE_FAUX_EXA", "AGENTRUN_SERVE_FAUX_FIRECRAWL", "AGENTRUN_SERVE_FAUX_FIRECRAWL_KEYED",
  "AGENTRUN_SERVE_FAUX_JEV", "AGENTRUN_SERVE_FAUX_MONID", "AGENTRUN_SERVE_FAUX_NO_OLLAMA",
  "AGENTRUN_SERVE_FAUX_OPENROUTER", "AGENTRUN_SERVE_FAUX_PARALLEL", "AGENTRUN_SERVE_FAUX_UPSTREAM",
  "AGENTRUN_SERVE_FAUX_VENDOR_API", "AGENTRUN_SERVE_FAUX_WEB", "AGENTRUN_SERVE_HARNESSES", "AGENTRUN_SERVE_LEARNING",
  "AGENTRUN_SERVE_OPEN", "AGENTRUN_SERVE_OPENCODE_STANDIN", "AGENTRUN_SERVE_PORT", "AGENTRUN_SERVE_TOOL_PLANE",
  "AGENTRUN_SERVE_WEB_HOLDS", "AGENTRUN_SHARED_STORE", "AGENTRUN_SHARE_HOST",
  // The operator's sub-agents default (subagents-setting.ts SUBAGENTS_DEFAULT_ENV): a pane's claim resolves its run's
  // setting over it, as the server's capabilities say it.
  "AGENTRUN_SUBAGENTS_DEFAULT",
  // The headless harnesses that may run their own (SUBAGENTS_HARNESSES_ENV).
  "AGENTRUN_SUBAGENTS_HARNESSES",
  "AGENTRUN_WEBHOOK_PRIVATE_TARGETS", "AGENTRUN_WEB_JEV_OFF", "AGENTRUN_WORKSPACE_TOKENS",
  // The run's model: its name, route, gateway and price (AGENT_MODEL_PRICES: the host's price of each model on its gateway,
  // model-prices.ts), never its key.
  "AGENT_MODEL", "AGENT_MODEL_BASE_URL", "AGENT_MODEL_CODEX", "AGENT_MODEL_CODEX_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_FAST_PRICE",
  "AGENT_MODEL_GATEWAY_CACHE_WRITES", "AGENT_MODEL_GATEWAY_IDS", "AGENT_MODEL_GATEWAY_KIND", "AGENT_MODEL_PI", "AGENT_MODEL_PI_PRICE", "AGENT_MODEL_PRICE", "AGENT_MODEL_PRICES", "AGENT_MODEL_STRONG", "AGENT_MODEL_STRONG_PRICE",
  "AGENT_THINKING",
  // The operator's fal prices on the model gateway (fal-gateway-models.ts falOperatorPrices), which the run's fal tool
  // holds and books each job at: without them every fal job of the run is refused.
  "AGENT_FAL_PRICES",
  // Whether the run's fal tool holds a job it can't price from its input at an estimate (fal-price.ts falEstimating).
  "AGENT_FAL_ESTIMATE",
  // The browser's rate, which the run reads before holding and booking session time.
  "AGENTRUN_BROWSER_USD_PER_HOUR_BROWSERBASE", "AGENTRUN_BROWSER_USD_PER_HOUR_KERNEL", "AGENTRUN_BROWSER_USD_PER_HOUR_CDP",
  // Whether a sub-agent browses in a tab of its own (tools.ts browserTool).
  "AGENTRUN_BROWSER_CHILD_TABS",
  // The faux browser's switches a test sets for the run it starts.
  "FAUX_BROWSER_LOG", "FAUX_BROWSER_PERSON_MS",
];

/** Other settings the code a run's process loads reads by name: model routes, computer providers' endpoints (the run
 *  builds its computer's description; the runner starts it), where this server is reached from, the harnesses' own. */
export const READ_SETTINGS: readonly string[] = [
  "ANTHROPIC_BASE_URL", "OLLAMA_HOST", "OLLAMA_CONTEXT_LENGTH", "TYPESAFE_BASE_URL", "FIRECRAWL_PROXY_BASE_URL",
  "BROWSERBASE_BASE_URL", "BROWSERBASE_CONNECT_BASE_URL", "KERNEL_BASE_URL", "E2B_SANDBOX_URL", "MODAL_SERVER_URL", "PHONE_HARNESS_APKS",
  "RENDER_EXTERNAL_URL", "CLUSTER_INTERNAL_CIDRS",
  "BASH_DEFAULT_TIMEOUT_MS", "BASH_MAX_TIMEOUT_MS", "MAX_MCP_OUTPUT_TOKENS", "CLAUDE_AGENT_SDK_VERSION",
  "CLAUDE_CODE_AUTO_COMPACT_WINDOW", "CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH", "CLAUDE_STREAM_IDLE_TIMEOUT_MS", "CLAUDE_SECURESTORAGE_CONFIG_DIR",
  "CLAUDE_CODE_MAX_OUTPUT_TOKENS", "CODEX_BIN", "OPENCODE_BIN", "OPENCODE_DB", "COPILOT_HOME", "CURSOR_CONFIG_DIR",
  // Open: each points a harness at the runner's own home for it.
  "CLAUDE_CONFIG_DIR", "CODEX_HOME",
];

/** Settings a package the run's process loads reads by a name of its own, each with the package that reads it
 *  (run-env-names.test.mjs finds the name in that package's code). */
export const PACKAGE_SETTINGS: Readonly<Record<string, string>> = {
  // pi-ai's providers' settings a run's model reads beside its key: Vertex's project and region, Cloudflare's gateway, a
  // federation rule, the prompt cache's retention.
  GOOGLE_CLOUD_PROJECT: "@earendil-works/pi-ai",
  GCLOUD_PROJECT: "@earendil-works/pi-ai",
  GOOGLE_CLOUD_LOCATION: "@earendil-works/pi-ai",
  CLOUDFLARE_ACCOUNT_ID: "@earendil-works/pi-ai",
  CLOUDFLARE_GATEWAY_ID: "@earendil-works/pi-ai",
  ANTHROPIC_FEDERATION_RULE_ID: "@earendil-works/pi-ai",
  PI_CACHE_RETENTION: "@earendil-works/pi-ai",
  // Bedrock's profile name, region and switches (its keys are secrets, on the pipe).
  AWS_PROFILE: "@earendil-works/pi-ai",
  AWS_REGION: "@earendil-works/pi-ai",
  AWS_DEFAULT_REGION: "@earendil-works/pi-ai",
  AWS_BEDROCK_SKIP_AUTH: "@earendil-works/pi-ai",
  AWS_BEDROCK_FORCE_CACHE: "@earendil-works/pi-ai",
  AWS_BEDROCK_FORCE_HTTP1: "@earendil-works/pi-ai",
  // Azure OpenAI's endpoint, API version and deployments: its catalog's models name no endpoint, so a run's Azure model
  // has none without these (its key is a secret, on the pipe).
  AZURE_OPENAI_BASE_URL: "@earendil-works/pi-ai",
  AZURE_OPENAI_RESOURCE_NAME: "@earendil-works/pi-ai",
  AZURE_OPENAI_API_VERSION: "@earendil-works/pi-ai",
  AZURE_OPENAI_DEPLOYMENT_NAME_MAP: "@earendil-works/pi-ai",
  // Kimi Code's sign-in host, which its token's refresh asks.
  KIMI_CODE_OAUTH_HOST: "@earendil-works/pi-ai",
  KIMI_OAUTH_HOST: "@earendil-works/pi-ai",
  // pi-coding-agent, which a workflow's model nodes run in the run's process (workflow/runner.ts).
  OPENAI_BASE_URL: "@earendil-works/pi-coding-agent",
  PI_OFFLINE: "@earendil-works/pi-coding-agent",
  PI_SKIP_VERSION_CHECK: "@earendil-works/pi-coding-agent",
  // Open: points pi at the runner's own agent folder.
  PI_CODING_AGENT_DIR: "@earendil-works/pi-coding-agent",
};

/** Only the runner can enable automatic GitHub and 1Password command grants. Unset preserves existing deployments.
 *  Strict and unrecognized settings withhold both, as does any bash policy. Trusted operations use the claim directly. */
export function commandGrantsAllowed(env: NodeJS.ProcessEnv, bashPolicy: string | undefined): boolean {
  const policy = env.AGENTRUN_COMMAND_GRANTS;
  return bashPolicy === undefined && (policy === undefined || policy === "legacy");
}

/** Every name a run's process is started with, where its runner has it. */
export const RUN_ENV_NAMES: ReadonlySet<string> = new Set([...PROCESS_ENV, ...LOCALE_ENV, ...AGENTRUN_ENV, ...READ_SETTINGS, ...Object.keys(PACKAGE_SETTINGS)]);

/** The names a test's faux modules (test/fixtures, decisions' packages/decisions/src/testing/faux-system-one.ts) read in a faux run's process. */
const FAUX_TEST = /^(AGENTRUN_TEST_|AGENTRUN_FAUX_|FAUX_)[A-Z0-9_]+$/;

/** A Kubernetes service link's address (<SERVICE>_PORT=tcp://10.0.0.1:443): the platform's, even where the service's
 *  name makes it a name on the list (a service named agentrun-serve gives AGENTRUN_SERVE_PORT). */
const LINK_ADDRESS = /^(tcp|udp|sctp):\/\//;

/** Whether variable `name` (holding `value`) is one a run's process is started with; `faux`, a faux run's. */
export function forRun(name: string, value: string | undefined, faux = false): boolean {
  if (name.endsWith("_PORT") && LINK_ADDRESS.test(value ?? "")) return false;
  return RUN_ENV_NAMES.has(name) || (faux && FAUX_TEST.test(name) && !keyShaped(name));
}

/** The runner's own secrets, which a run never gets, not even in the runner's in-process environment: the server's
 *  tokens (the token and the token list) and API key, the seal key (the runner holds it as its sealKey), the store's connection (its URL holds a
 *  database password), the launch hook's signing secret (the server's alone), and the Composio account key, which the
 *  runner's claim alone reads (composio-made.ts composioEnvKey) and sends only as a granted Composio server's MCP header.
 *  And every OpenTelemetry setting (OTEL_*: OTEL_EXPORTER_OTLP_HEADERS holds a backend's key): a run's process is never
 *  handed them, in an environment or on its pipe. It posts its trace over its channel and the runner exports it
 *  (otel/tracer.ts postedTracing, tracePosts), so no harness, tool or computer of a run has them. And every Sentry
 *  setting (SENTRY_*: SENTRY_DSN holds the operator's key, sentry.ts), so a Sentry SDK in a run never reports to the
 *  operator's project. And the second logs endpoint (otel/logs-on.ts SECOND_LOGS_ENDPOINT), the operator's own collector:
 *  a run neither learns its address nor sends it anything. */
const RUNNER_ONLY = (name: string): boolean => name === OPERATOR_KEY || name === "AGENTRUN_EMBEDDED_GRANT" || name === "AGENTRUN_EMBEDDED_GRANTS" || name === "AGENTRUN_KEEP_UNSAVED_FILES" || name === "AGENTRUN_ONE_FILE_SYSTEM" || name === "AGENTRUN_OWNED_COMPUTERS" || name === "AGENTRUN_TOKEN" || name === "AGENTRUN_TOKENS" || name === "AGENTRUN_API_KEY" || name === SEAL_KEY_ENV || name === LAUNCH_HOOK_SECRET_ENV || name === EMAIL_HOOK_SECRET_ENV || name === WEBHOOK_SECRET_ENV || name === RELAY_SIGNING_KEY_ENV || name === COMPOSIO_KEY_ENV || name === SECOND_LOGS_ENDPOINT || name.startsWith("AGENTRUN_STORE_") || name.startsWith("OTEL_") || name.startsWith("SENTRY_");

/** A run's environment as the runner hands its loops (AdapterSpecDeps.env): this process's, less the runner's own
 *  secrets, with every other secret the launcher's pipe handed it (a model key, a tool key, a box key) readable by name
 *  but not enumerable, as secrets.ts withSecrets makes them: code that reads one by name (the model route) finds it, and
 *  a spread of the object or a spawn given it carries none. */
export function runEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) if (!RUNNER_ONLY(name)) out[name] = value;
  for (const name of SECRET_NAMES) {
    if (RUNNER_ONLY(name)) continue;
    const value = secret(name);
    if (value !== undefined) Object.defineProperty(out, name, { value, enumerable: false, writable: false, configurable: false });
  }
  return bindJev(out, hostedJev(env, secret(OPERATOR_KEY)));
}
