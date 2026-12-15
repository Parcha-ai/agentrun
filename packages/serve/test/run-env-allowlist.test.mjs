// A run's process is started with a list of names from its runner's environment (runner/run-env.ts, run-child-host.ts
// childEnv): each a setting the run's code reads, written out. What a platform puts in every container (Northflank's NF_*,
// Kubernetes' KUBERNETES_* and each service's link variables, a workload identity's GOOGLE_APPLICATION_CREDENTIALS, the
// pod's HOSTNAME), a pointer to a credential a host's shell holds, a name under agentrun's own prefixes that no code reads,
// and any other variable an operator sets never reaches the code a run executes: none in the run's process's environment
// as the kernel holds it (/proc/<pid>/environ). The other programs serve starts get lists of their own (helper-env.ts,
// harness-install.ts npmEnv). Every value here is fake.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { storeOn } from "./store-helpers.mjs";

const { childLoops } = await import("../dist/runner/run-child-host.js");
const { launchBody } = await import("../dist/run-launch.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { forRun, RUN_ENV_NAMES } = await import("../dist/runner/run-env.js");
const { GATEWAY_SETTING } = await import("../dist/model-gateway.js");
const { RUN_CHILD_ENDPOINTS } = await import("../dist/runner/run-child-endpoints.js");
const helpers = await import("../dist/helper-env.js");
const install = await import("../dist/harness-install.js");

const SEAL_KEY = Buffer.alloc(32, 7);
const fake = (label) => `not-a-secret-canary-${label}`;

/** What a Northflank runner pod's container holds that is not agentrun's, by name: the platform's own variables, the
 *  Kubernetes API's and a service's link variables (one whose service name starts like agentrun's), the workload
 *  identity's file, the pod's host name, and a variable an operator set for something else. */
const PLATFORM = {
  NF_HOSTS: fake("nf-hosts"),
  NF_OBJECT_ID: fake("nf-object"),
  NF_DEPLOYMENT_SHA: fake("nf-sha"),
  NF_PROJECT_ID: fake("nf-project"),
  NF_SERVICE_ID: fake("nf-service"),
  KUBERNETES_SERVICE_HOST: "10.96.0.1",
  KUBERNETES_SERVICE_PORT: "443",
  KUBERNETES_SERVICE_PORT_HTTPS: "443",
  KUBERNETES_PORT: "tcp://10.96.0.1:443",
  KUBERNETES_PORT_443_TCP: "tcp://10.96.0.1:443",
  KUBERNETES_PORT_443_TCP_ADDR: "10.96.0.1",
  KUBERNETES_PORT_443_TCP_PORT: "443",
  KUBERNETES_PORT_443_TCP_PROTO: "tcp",
  AGENTRUN_SERVER_PROD_SERVICE_HOST: "10.96.7.7",
  AGENTRUN_SERVER_PROD_SERVICE_PORT: "7340",
  AGENTRUN_SERVER_PROD_PORT: "tcp://10.96.7.7:7340",
  AGENTRUN_SERVER_PROD_PORT_7340_TCP_ADDR: "10.96.7.7",
  GOOGLE_APPLICATION_CREDENTIALS: `/tmp/${fake("gcpcreds")}`,
  HOSTNAME: fake("pod-host"),
  OPERATOR_PLAIN_CANARY: fake("operator-plain"),
};

/** What the run's process still gets: the process's own (Node's options among them), a locale category, agentrun's
 *  settings (one named like a port), the model's route, a provider's setting. */
const KEPT = {
  PATH: process.env.PATH,
  HOME: "/tmp",
  LANG: "C.UTF-8",
  LC_CTYPE: "C.UTF-8",
  TZ: "UTC",
  NODE_OPTIONS: "--no-warnings",
  AGENTRUN_MAX_RUNS: "1",
  AGENTRUN_SERVE_PORT: "7340",
  AGENT_MODEL_BASE_URL: "http://127.0.0.1:4000",
  ANTHROPIC_BASE_URL: "http://127.0.0.1:4000",
  GOOGLE_CLOUD_PROJECT: "not-a-project",
};

/** Pointers to a credential that a host's shell holds: an ssh agent's socket, GnuPG's home and agent, a cloud CLI's
 *  config, docker's config and certificates, the session bus. */
const POINTERS = {
  SSH_AUTH_SOCK: `/tmp/${fake("ssh-sock")}`,
  GNUPGHOME: `/tmp/${fake("gnupg")}`,
  GPG_AGENT_INFO: fake("gpg-agent"),
  CLOUDSDK_CONFIG: `/tmp/${fake("gcloud")}`,
  AWS_CONFIG_FILE: `/tmp/${fake("aws")}`,
  DOCKER_CONFIG: `/tmp/${fake("docker")}`,
  DOCKER_CERT_PATH: `/tmp/${fake("docker-cert")}`,
  DOCKER_HOST: `unix:///tmp/${fake("docker-sock")}`,
  DBUS_SESSION_BUS_ADDRESS: fake("dbus"),
};

/** Names under agentrun's, pi's, the locale's, the faux's and the model's prefixes that no code of a run reads. */
const UNREAD = {
  PI_STASH_JSON: fake("pi"),
  LC_PAYLOAD: fake("lc"),
  FAUX_STASH: fake("faux"),
  AGENT_MODELS_AUTH: fake("agent-models"),
  AGENTRUN_UNREAD_THING: fake("agentrun-unread"),
};

/** A run's process that writes its environment as the kernel holds it (/proc/self/environ) to the file its one argument
 *  names, then exits. */
const DUMP = `require("node:fs").writeFileSync(process.argv.at(-1), require("node:fs").readFileSync("/proc/self/environ").toString("latin1")); process.exit(0);`;
const namesOf = (text) => text.split("\0").filter(Boolean).map((pair) => pair.slice(0, pair.indexOf("=")));

/** The environment a run's process is started with by a runner whose environment is `env`. */
async function startedWith(t, env, { log = () => {}, savedBase, refused } = {}) {
  const { store, dir: data } = await storeOn(t);
  if (savedBase !== undefined) {
    await store.settings.put(GATEWAY_SETTING, { v: 1, base_url: savedBase, ids: "as_named", models: {} });
  }
  await store.agents.create({ id: "agent", name: "Plain" }, { id: "rev", kind: "agentic", body: { instructions: "Answer." } });
  const body = launchBody({ input: { content: "Answer." }, title: "Answer", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5-5" } });
  await store.runs.create({ id: "run", agentId: "agent", revisionId: "rev" }, { body });
  const out = join(data, "environ.txt");
  const deps = { store, data, sealKey: SEAL_KEY, env, computerForClaim: async () => { throw new Error("no computer here"); } };
  const loop = childLoops({ deps, isolation: { kind: "process", why: "a test's runner" }, log, argv: [process.execPath, "-e", DUMP, out] })({
    signal: new AbortController().signal, journal: (claim) => store.journal(claim), flush: async () => {}, delivered: Promise.resolve(), redact: heldRedactor((text) => text),
  });
  const claim = await store.claim("run", "fixture", { leaseMs: 60_000 });
  await assert.rejects(loop.start(claim), refused ?? /ended with its run/);
  if (refused !== undefined) {
    assert.equal(existsSync(out), false, "the child did not start");
    return;
  }
  return readFileSync(out, "latin1");
}

test("a run's process is started with no variable the platform or an operator put in its runner's container: no NF_*, KUBERNETES_*, service link, GOOGLE_APPLICATION_CREDENTIALS or HOSTNAME, and no plain canary", { timeout: 60_000 }, async (t) => {
  const environ = await startedWith(t, { ...PLATFORM, ...KEPT });
  const names = namesOf(environ);
  assert.deepEqual(names.filter((name) => name in PLATFORM), [], "no platform or operator variable's name in the run's process environment");
  for (const [name, value] of Object.entries(PLATFORM)) if (value.startsWith("not-a-secret") || value.startsWith("/tmp/not-a-secret")) assert.ok(!environ.includes(value), `${name}'s value is not in the run's process environment`);
  for (const name of Object.keys(KEPT)) assert.ok(names.includes(name), `${name} still reaches the run's process`);
});

/** Asserts no name of `vars`, and no value, is in the environment of a run's process whose runner holds them with KEPT. */
async function absent(t, vars) {
  const environ = await startedWith(t, { ...vars, ...KEPT });
  assert.deepEqual(namesOf(environ).filter((name) => name in vars), [], "names that reached the run's process");
  for (const [name, value] of Object.entries(vars)) assert.ok(!environ.includes(value), `${name}'s value reached the run's process`);
}

test("a pointer to a credential a host's shell holds (an ssh agent, GnuPG, a cloud CLI's config, docker's config, certificates and daemon, the session bus) never reaches a run's process", { timeout: 60_000 }, (t) => absent(t, POINTERS));

test("a name under agentrun's, pi's, the locale's, the faux's or the model's prefix that no code of a run reads never reaches a run's process", { timeout: 60_000 }, (t) => absent(t, UNREAD));

test("no secret reaches a run's process from its runner's environment: a computer provider's key, a key-shaped name under agentrun's prefix, the store's address under its own name and a deployment's", { timeout: 60_000 }, async (t) => {
  const keys = { DAYTONA_API_KEY: fake("daytona-key"), AGENTRUN_PLAIN_TOKEN: fake("agentrun-token"), AGENTRUN_STORE_URL: `postgres://agentrun:${fake("store")}@db.invalid/agentrun`, AGENTRUN_RUNNER_STORE_URL: `postgres://agentrun:${fake("runner-store")}@db.invalid/agentrun` };
  await absent(t, keys);
  for (const name of Object.keys(keys)) assert.equal(forRun(name, keys[name]), false, `${name} is not on the list`);
});

/** A run's process environment, as the kernel holds it, as an object. */
const envOf = (environ) => Object.fromEntries(environ.split("\0").filter(Boolean).map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)]));

const URL_LOGIN = encodeURIComponent("fixture@person");
const URL_PASSWORD = encodeURIComponent("fixture:password");
const userinfo = (address) => address.replace("://", `://${URL_LOGIN}:${URL_PASSWORD}@`);
const refusalOf = (name) => (error) => {
  assert.equal(error.message, `The child environment setting ${name} has an invalid endpoint or unsupported credentials.`);
  assert.equal(error.cause, undefined);
  return true;
};

test("every allowed endpoint setting has a child projection for its consumer grammar", () => {
  // These are mode flags. Azure's resource name forms a host even though its name has no endpoint suffix.
  const flags = new Set(["AGENTRUN_SHARE_HOST", "NODE_USE_ENV_PROXY"]);
  const endpoints = [...RUN_ENV_NAMES].filter((name) =>
    name === "AZURE_OPENAI_RESOURCE_NAME" || (!flags.has(name) && /_(?:url|proxy|host|hosts|origins|bind)$/i.test(name)));
  assert.deepEqual(Object.keys(RUN_CHILD_ENDPOINTS).sort(), endpoints.sort());
});

test("the proxy login stays in the runner and the child receives the same endpoint without it", { timeout: 60_000 }, async (t) => {
  const wanted = {
    HTTP_PROXY: "http://proxy.invalid:8080/tunnel?mode=example#relay",
    HTTPS_PROXY: "https://[2001:db8::1]:8443",
    http_proxy: "http://proxy.invalid",
    https_proxy: "https://proxy.invalid",
  };
  const base = Object.freeze({
    ...KEPT,
    HTTP_PROXY: userinfo(wanted.HTTP_PROXY),
    HTTPS_PROXY: userinfo(wanted.HTTPS_PROXY),
    http_proxy: `http://${URL_LOGIN}@proxy.invalid`,
    https_proxy: `https://:${URL_PASSWORD}@proxy.invalid`,
    NO_PROXY: "localhost, .example.invalid",
    OLLAMA_HOST: "[::1]:11434",
    AGENTRUN_PUBLIC_URL: userinfo("https://serve.invalid/attach?route=example#dial"),
    RENDER_EXTERNAL_URL: "HTTPS://Serve.Example.Invalid:443/",
    FIRECRAWL_PROXY_BASE_URL: "http://127.0.0.1:4001/web",
  });
  const logs = [];
  for (let start = 0; start < 2; start++) {
    const env = envOf(await startedWith(t, base, { log: (line) => logs.push(line) }));
    for (const [name, value] of Object.entries(wanted)) assert.equal(env[name], value, name);
    assert.equal(env.NO_PROXY, base.NO_PROXY);
    assert.equal(env.OLLAMA_HOST, base.OLLAMA_HOST);
    assert.equal(env.AGENTRUN_PUBLIC_URL, "https://serve.invalid/attach?route=example#dial");
    assert.equal(env.RENDER_EXTERNAL_URL, base.RENDER_EXTERNAL_URL);
    assert.equal(env.FIRECRAWL_PROXY_BASE_URL, base.FIRECRAWL_PROXY_BASE_URL);
  }
  assert.equal(base.HTTP_PROXY, userinfo(wanted.HTTP_PROXY));
  assert.deepEqual(logs.filter((line) => line.includes("removed URL credentials")).sort(),
    [...Object.keys(wanted), "AGENTRUN_PUBLIC_URL"].map((name) => `removed URL credentials from child environment setting ${name}`).sort());
});

test("an ambiguous proxy or credentialed strict endpoint refuses before spawn with value-free words", { timeout: 60_000 }, async (t) => {
  const malformed = `http://${URL_LOGIN}@${URL_PASSWORD}@proxy.invalid`;
  const entries = {
    HTTP_PROXY: malformed,
    FIRECRAWL_PROXY_BASE_URL: userinfo("https://relay.invalid/web"),
    ANTHROPIC_BASE_URL: userinfo("https://model.invalid/v1"),
    OLLAMA_HOST: `${URL_LOGIN}:${URL_PASSWORD}@localhost:11434`,
    AGENTRUN_API_ONLY_MCP_ORIGINS: `https://mcp.invalid,${userinfo("https://other.invalid")}`,
  };
  for (const [name, value] of Object.entries(entries)) {
    await startedWith(t, { ...KEPT, [name]: value }, { refused: refusalOf(name) });
  }
});

test("the spawn check includes a model endpoint read from saved settings", { timeout: 60_000 }, async (t) => {
  const base = Object.fromEntries(Object.entries(KEPT).filter(([name]) => name !== "AGENT_MODEL_BASE_URL"));
  const control = "https://model.invalid/v1";
  const env = envOf(await startedWith(t, base, { savedBase: control }));
  assert.equal(env.AGENT_MODEL_BASE_URL, control);
  assert.equal(base.AGENT_MODEL_BASE_URL, undefined);
  await startedWith(t, base, { savedBase: userinfo(control), refused: refusalOf("AGENT_MODEL_BASE_URL") });
});

test("a run whose runner names Azure OpenAI's resource, Bedrock's region and Node's proxy and CA switches has them in its process: pi-ai resolves the Azure endpoint there; NODE_PATH never reaches it", { timeout: 60_000 }, async (t) => {
  const { resolveAzureBaseUrl } = await import("@earendil-works/pi-ai/api/azure-openai-config");
  const settings = {
    AZURE_OPENAI_RESOURCE_NAME: "contoso-example",
    AZURE_OPENAI_API_VERSION: "2025-04-01-preview",
    AZURE_OPENAI_DEPLOYMENT_NAME_MAP: "gpt-5=contoso-gpt5",
    AWS_REGION: "eu-central-1",
    AWS_DEFAULT_REGION: "eu-central-1",
    AWS_BEDROCK_FORCE_HTTP1: "1",
    NODE_USE_ENV_PROXY: "1",
    NODE_USE_SYSTEM_CA: "1",
  };
  const env = envOf(await startedWith(t, { ...settings, ...KEPT, NODE_PATH: `/tmp/${fake("node-path")}` }));
  for (const [name, value] of Object.entries(settings)) assert.equal(env[name], value, `${name} reaches the run's process as its runner had it`);
  assert.equal(env.NODE_PATH, undefined, "NODE_PATH, which names where Node loads code from, does not");
  // The catalog's Azure models name no endpoint (baseUrl ""): the run's own environment must.
  assert.equal(resolveAzureBaseUrl({ baseUrl: "" }, { env }), "https://contoso-example.openai.azure.com/openai/v1");
  const without = Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith("AZURE_OPENAI_")));
  assert.throws(() => resolveAzureBaseUrl({ baseUrl: "" }, { env: without }), /Azure OpenAI base URL is required/, "a check of this test: with none of them, the endpoint is not resolved");
});

test("a run in its own process keeps the runner's browser prices", { timeout: 60_000 }, async (t) => {
  const { browserPrice } = await import("../dist/browser-cost.js");
  const env = envOf(await startedWith(t, {
    ...KEPT,
    AGENTRUN_BROWSER_USD_PER_HOUR_BROWSERBASE: "0.24",
    AGENTRUN_BROWSER_USD_PER_HOUR_KERNEL: "0.48",
    AGENTRUN_BROWSER_USD_PER_HOUR_CDP: "0.12",
  }));
  assert.deepEqual(["browserbase", "kernel", "cdp"].map((provider) => browserPrice(provider, env).usdPerHour), [0.24, 0.48, 0.12]);
});

test("a pi run in its own process uses AGENT_MODEL_PI and books it at AGENT_MODEL_PI_PRICE", { timeout: 90_000 }, async (t) => {
  const { agent, follow, responsesEndpoint, serve, withEnv } = await import("./support.mjs");
  const tokens = 1_000;
  const endpoint = await responsesEndpoint(t, "42", tokens);
  withEnv(t, {
    AGENT_MODEL_BASE_URL: endpoint.url,
    AGENT_MODEL_API_KEY: "fake-test-key",
    AGENT_MODEL: "gpt-fixture-default",
    AGENT_MODEL_PRICE: "1,2",
    AGENT_MODEL_PI: "gpt-fixture-pi",
    AGENT_MODEL_PI_PRICE: "3,4",
  });
  const { api } = await serve(t, { faux: undefined, childRuns: {} });
  assert.equal((await api("POST", "/agents", agent("pi-priced", { harness: "pi" }))).status, 201);
  const started = await api("POST", "/agents/pi-priced/runs", { input: { content: "What is six times seven?" } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  await follow(api, started.body.run_id, ["completed", "failed"], { deadlineMs: 60_000 });
  const view = (await api("GET", `/runs/${started.body.run_id}`)).body;
  assert.equal(view.status, "completed", JSON.stringify(view.error));
  assert.deepEqual(endpoint.models, ["gpt-fixture-pi"]);
  assert.equal(view.cost.usd, tokens * (3 + 4) / 1e6, "booked at AGENT_MODEL_PI_PRICE");
});

test("the list's rule: the named settings pass; a platform's variable, a pointer, a name no run reads and a service's link address never do", () => {
  for (const name of ["AGENTRUN_MAX_RUNS", "AGENT_MODEL", "AGENT_MODEL_BASE_URL", "LC_ALL", "LC_CTYPE", "PATH", "HOME", "TMPDIR", "NODE_OPTIONS", "PI_OFFLINE"]) assert.equal(forRun(name, "x"), true, `${name} passes`);
  for (const vars of [PLATFORM, POINTERS, UNREAD]) for (const [name, value] of Object.entries(vars)) assert.equal(forRun(name, value), false, `${name} does not pass`);
  assert.equal(forRun("AGENTRUN_SERVE_PORT", "7340"), true, "a setting named like a port, holding a port, passes");
  for (const proto of ["tcp", "udp", "sctp"]) assert.equal(forRun("AGENTRUN_SERVE_PORT", `${proto}://10.0.0.1:7340`), false, `a service link's <SERVICE>_PORT, holding its ${proto} address, does not`);
  for (const name of RUN_ENV_NAMES) assert.ok(!/^(NF_|KUBERNETES_)/.test(name) && !["GOOGLE_APPLICATION_CREDENTIALS", "HOSTNAME"].includes(name), `${name} is not the platform's`);
});

test("a faux run (its runner on a test's faux model) also passes the names a test's faux modules read, none key-shaped; no other run passes them", () => {
  for (const name of ["AGENTRUN_TEST_FAUX_CALLS", "AGENTRUN_FAUX_SYSTEM_ONE_CALLS", "FAUX_MCP_HOLD_AFTER_CALL"]) {
    assert.equal(forRun(name, "x", true), true, `${name} passes on a faux run`);
    assert.equal(forRun(name, "x"), false, `${name} does not pass on any other`);
  }
  for (const name of ["AGENTRUN_TEST_PLANTED_SECRET", "FAUX_API_KEY", "AGENTRUN_TEST_LIVE_TOKEN", "NF_HOSTS", "SSH_AUTH_SOCK"]) assert.equal(forRun(name, "x", true), false, `${name} does not pass on a faux run`);
});

const EVERYTHING = { ...PLATFORM, ...POINTERS, ...UNREAD, PATH: "/usr/bin:/bin", HOME: "/home/someone", LANG: "C.UTF-8", LC_ALL: "C", TMPDIR: "/tmp", DISPLAY: ":0", AGENTRUN_SEAL_KEY: fake("seal"), AGENTRUN_STORE_URL: fake("store"), npm_config_registry: "http://127.0.0.1:9/", NPM_CONFIG_OMIT: "optional", npm_config__auth_token: fake("npm-token") };

test("a helper program the server starts (pdf_pages, ps, nvidia-smi, the runner's helper calls) gets PATH, the locale and TMPDIR, and nothing else", () => {
  assert.deepEqual([...helpers.HELPER_ENV_NAMES], ["PATH", "LANG", "LC_ALL", "TMPDIR"]);
  assert.deepEqual(helpers.helperEnv(EVERYTHING), { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", LC_ALL: "C", TMPDIR: "/tmp" });
});

test("the desktop opener gets the person's desktop's and browser's variables, and no platform variable, credential pointer but the session bus, or secret", () => {
  assert.equal(typeof helpers.openerEnv, "function", "helper-env.ts has openerEnv");
  const env = helpers.openerEnv(EVERYTHING);
  assert.deepEqual(env, { PATH: "/usr/bin:/bin", HOME: "/home/someone", LANG: "C.UTF-8", LC_ALL: "C", TMPDIR: "/tmp", DISPLAY: ":0", DBUS_SESSION_BUS_ADDRESS: POINTERS.DBUS_SESSION_BUS_ADDRESS });
});

test("npm, which a harness's first use runs, gets what npm reads and npm's own settings, and no platform variable, credential pointer, secret or key-shaped name", () => {
  assert.equal(typeof install.npmEnv, "function", "harness-install.ts has npmEnv");
  assert.deepEqual(install.npmEnv(EVERYTHING), { PATH: "/usr/bin:/bin", HOME: "/home/someone", TMPDIR: "/tmp", LANG: "C.UTF-8", LC_ALL: "C", npm_config_registry: "http://127.0.0.1:9/", NPM_CONFIG_OMIT: "optional" });
  // Node's switches that make npm's fetch use the system CA store and the proxy variables reach npm too.
  const switches = { NODE_USE_SYSTEM_CA: "1", NODE_USE_ENV_PROXY: "1", NODE_OPTIONS: "--require /tmp/x.js", NODE_PATH: "/tmp/lib" };
  assert.deepEqual(install.npmEnv({ ...EVERYTHING, ...switches }), { ...install.npmEnv(EVERYTHING), NODE_USE_SYSTEM_CA: "1", NODE_USE_ENV_PROXY: "1" });
});
