// The runner API's tests' helpers: a self-signed certificate and its pin (the openssl CLI makes it, as an operator would),
// the API started over a test's store on loopback, and a client that calls it as a runner does, over TLS pinned to the
// certificate's key.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { fetch } from "undici";

const { startRunnerApi } = await import("../dist/runner-api/routes.js");
const { keyHashesOf, runnerSourcesOf, sha256Hex } = await import("../dist/runner-api/auth.js");
const { pinnedAgent, serverTlsOf } = await import("../dist/runner-api/tls.js");
const { migrationsIn } = await import("../dist/store/postgres/migrate.js");
const { SCHEMA_VERSION } = await import("../dist/store/schema.js");

/** A self-signed P-256 certificate for 127.0.0.1, made by the openssl CLI in a directory removed after the test: its PEM
 *  key and certificate and the certificate's pin. With no openssl the test fails: the API serves TLS only. */
export function tlsPair(t) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-runner-api-tls-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = join(dir, "key.pem");
  const cert = join(dir, "cert.pem");
  const made = spawnSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-keyout", key, "-out", cert], { stdio: "ignore" });
  if (made.status !== 0) throw new Error("the openssl CLI made no self-signed certificate: the runner API's tests need it");
  return serverTlsOf(readFileSync(key, "utf8"), readFileSync(cert, "utf8"), { key: "key", cert: "cert" });
}

/** A runner key: 32 random bytes, base64url. */
export const runnerKey = () => randomBytes(32).toString("base64url");

/** The runner API over `store` (the server's), on loopback at a free port, taking `keys` and the sources `hosts`
 *  (AGENTRUN_RUNNER_HOSTS' form). Closed after the test. */
export async function apiOver(t, store, { keys = [runnerKey()], hosts = "127.0.0.1", caps = { maxClaims: 100, maxLive: 10 }, leaseMs = 30_000, kind, waitMaxMs, tls: given, port = 0, opens, proxies } = {}) {
  const tls = given ?? tlsPair(t);
  const lines = [];
  const storeKind = kind ?? (process.env.AGENTRUN_TEST_PG_URL ? "postgres" : "sqlite");
  const api = await startRunnerApi({
    store, caps, leaseMs, log: (line) => lines.push(line),
    schema: { kind: storeKind, known: storeKind === "postgres" ? migrationsIn().at(-1).version : SCHEMA_VERSION },
    sources: runnerSourcesOf(hosts, "AGENTRUN_RUNNER_HOSTS"),
    keyHashes: keyHashesOf(keys.map(sha256Hex).join(","), "AGENTRUN_RUNNER_KEY_HASHES"),
    tls, port, host: "127.0.0.1",
    ...(waitMaxMs !== undefined ? { waitMaxMs } : {}),
    ...(opens ? { opens } : {}),
    ...(proxies ? { proxies } : {}),
  });
  const agent = pinnedAgent(tls.pin);
  t.after(async () => {
    await agent.close();
    await api.close();
  });
  const url = `https://127.0.0.1:${api.port}`;
  /** One call as a runner makes it: `key` (default the first), `runner` (its name header), and on a claim route the
   *  claim's `token` and `epoch`. Answers the status and the JSON body. */
  const call = async (method, path, { key = keys[0], runner = "runner-1", token, epoch, body } = {}) => {
    const headers = { "content-type": "application/json" };
    if (key !== null) headers.authorization = `Bearer ${key}`;
    if (runner !== null) headers["agentrun-runner"] = runner;
    if (token !== undefined) headers["agentrun-claim-token"] = token;
    if (epoch !== undefined) headers["agentrun-claim-epoch"] = String(epoch);
    const response = await fetch(`${url}${path}`, { method, headers, dispatcher: agent, ...(method === "GET" ? {} : { body: JSON.stringify(body ?? {}) }) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : {} };
  };
  return { api, url, pin: tls.pin, tls, keys, call, lines };
}
