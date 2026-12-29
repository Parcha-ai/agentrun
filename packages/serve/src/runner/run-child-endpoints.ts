import { httpsBase, keyBase } from "@parcha/agentrun-computer";
import { apiOnlyMcpOriginsFrom } from "../env-switch.js";
import { ollamaBase } from "../ollama-provider.js";
import { gatewayBase, modelGatewayBase } from "../provider.js";
import { ClaimRefused } from "./loop-contract.js";

type ProjectEndpoint = (value: string, name: string) => string | void;

function httpUrl(value: string): URL {
  const url = URL.parse(value);
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) throw new TypeError();
  return url;
}

/** Remove only the authority's userinfo. Keep the endpoint's spelling, port, path, query and fragment. */
function stripHttpLogin(value: string): string | void {
  const url = httpUrl(value);
  const raw = value.trim();
  const parts = /^(https?:\/\/)([^/?#\\]*)(.*)$/i.exec(raw);
  const authority = parts?.[2] ?? "";
  const at = authority.indexOf("@");
  if (!url.username && !url.password && at < 0) return;
  if (!parts || at < 0 || at !== authority.lastIndexOf("@") || /[\s\\]/.test(raw)) throw new TypeError();
  const stripped = `${parts[1]}${authority.slice(at + 1)}${parts[3]}`;
  const clean = httpUrl(stripped);
  if (url.host !== clean.host || url.pathname !== clean.pathname || url.search !== clean.search || url.hash !== clean.hash) throw new TypeError();
  return stripped;
}

function httpWithoutLogin(value: string): void {
  const url = httpUrl(value);
  if (url.username || url.password) throw new TypeError();
}

/** A host, host list or proxy bypass entry has no authority that can carry userinfo. */
function hostSetting(value: string): void {
  if (value.includes("@") || value.includes("://")) throw new TypeError();
}

/** URL and host settings have the grammar of their child-side readers. The boolean name allowlist is separate. */
export const RUN_CHILD_ENDPOINTS: Readonly<Record<string, ProjectEndpoint>> = Object.freeze({
  // Node and the computer package use HTTP(S) proxy URLs and comma-separated bypass entries.
  HTTP_PROXY: stripHttpLogin,
  HTTPS_PROXY: stripHttpLogin,
  http_proxy: stripHttpLogin,
  https_proxy: stripHttpLogin,
  NO_PROXY: hostSetting,
  no_proxy: hostSetting,
  // The advertised server URL is parsed as HTTP(S); its userinfo is never needed to name the server.
  AGENTRUN_PUBLIC_URL: stripHttpLogin,
  RENDER_EXTERNAL_URL: stripHttpLogin,
  // Origin lists and key-bearing endpoints retain their consumers' refusals.
  AGENTRUN_API_ONLY_MCP_ORIGINS: (value) => { apiOnlyMcpOriginsFrom(value); },
  AGENT_MODEL_BASE_URL: (value, name) => { modelGatewayBase(value, name); },
  ANTHROPIC_BASE_URL: (value, name) => { gatewayBase(name, value); },
  OLLAMA_HOST: (value) => { ollamaBase({ OLLAMA_HOST: value }); },
  TYPESAFE_BASE_URL: (value, name) => { httpsBase(value.trim(), name); },
  FIRECRAWL_PROXY_BASE_URL: (value, name) => { keyBase(value.trim(), name, ["http:", "https:"]); },
  AGENTRUN_ARCHIL_S3_URL: (value, name) => { keyBase(value.trim(), name, ["http:", "https:"]); },
  BROWSERBASE_BASE_URL: (value, name) => { httpsBase(value.trim(), name); },
  BROWSERBASE_CONNECT_BASE_URL: (value, name) => { keyBase(value.trim(), name, ["https:", "wss:"]); },
  KERNEL_BASE_URL: (value, name) => { httpsBase(value.trim(), name); },
  // A set Modal or E2B override still makes its provider refuse; no credential is needed for that decision.
  MODAL_SERVER_URL: httpWithoutLogin,
  E2B_SANDBOX_URL: httpWithoutLogin,
  AGENTRUN_LAUNCH_HOOK_URL: httpWithoutLogin,
  OPENAI_BASE_URL: httpWithoutLogin,
  AZURE_OPENAI_BASE_URL: httpWithoutLogin,
  AZURE_OPENAI_RESOURCE_NAME: hostSetting,
  KIMI_CODE_OAUTH_HOST: httpWithoutLogin,
  KIMI_OAUTH_HOST: httpWithoutLogin,
  AGENTRUN_PRIVATE_HOSTS: hostSetting,
  AGENTRUN_RUNNER_HOSTS: hostSetting,
  AGENTRUN_RUNNER_LIVE_HOST: hostSetting,
  AGENTRUN_RUNNER_LIVE_BIND: hostSetting,
});

export function projectChildEndpoint(name: string, value: string): string {
  if (!value.trim()) return value;
  try {
    return RUN_CHILD_ENDPOINTS[name]!(value, name) ?? value;
  } catch {
    // The parser's error and cause may contain parts of the original endpoint.
    throw new ClaimRefused(`The child environment setting ${name} has an invalid endpoint or unsupported credentials.`);
  }
}
