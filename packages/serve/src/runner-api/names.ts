// The runner API's settings, by the names every deployment sets them by (docs/design/runner-holds-no-tenant-secrets.md,
// section 0). The server serves the API (runner-api/routes.ts) when AGENTRUN_RUNNER_API is `on`; a runner whose
// environment names AGENTRUN_RUNNER_SERVER_URL runs in remote mode (runner/remote-mode.ts) and holds no store URL, no
// seal key and no Archil key.

/** The server's switch: `on` serves the runner API. */
export const RUNNER_API_ENV = "AGENTRUN_RUNNER_API";
/** The API's port on the server. */
export const RUNNER_API_PORT_ENV = "AGENTRUN_RUNNER_API_PORT";
/** The port when none is named. */
export const RUNNER_API_DEFAULT_PORT = 8788;
/** The runner keys the server takes, each as the SHA-256 (hex) of the key, comma separated: two during a rotation. */
export const RUNNER_KEY_HASHES_ENV = "AGENTRUN_RUNNER_KEY_HASHES";
/** The API certificate's private key (PEM): a secret, handed over the launcher's pipe. */
export const RUNNER_TLS_KEY_ENV = "AGENTRUN_RUNNER_TLS_KEY";
/** The API's self-signed certificate (PEM). Not secret. */
export const RUNNER_TLS_CERT_ENV = "AGENTRUN_RUNNER_TLS_CERT";
/** The Ed25519 key (PKCS#8 PEM) the server signs its dial and live-view proofs with: a secret of the server's alone. */
export const RELAY_SIGNING_KEY_ENV = "AGENTRUN_RELAY_SIGNING_KEY";
/** The most claims one runner holds through the API at once. */
export const RUNNER_MAX_CLAIMS_ENV = "AGENTRUN_RUNNER_MAX_CLAIMS";
/** The most runners one runner key keeps live at once. */
export const RUNNER_MAX_LIVE_ENV = "AGENTRUN_RUNNER_MAX_LIVE";
/** The lease a claim made through the API holds (ms): long enough to ride through a server's redeploy handoff. */
export const RUNNER_REMOTE_LEASE_ENV = "AGENTRUN_RUNNER_REMOTE_LEASE_MS";
/** The hosts the server takes the API's requests from, and dials runners at: names, IPv4 addresses and IPv4 blocks. */
export const RUNNER_HOSTS_ENV = "AGENTRUN_RUNNER_HOSTS";

/** The runner's: where the server's runner API answers (`https://<host>:<port>`). Set, the runner runs in remote mode. */
export const RUNNER_SERVER_URL_ENV = "AGENTRUN_RUNNER_SERVER_URL";
/** The runner's key: a secret, handed over the launcher's pipe. */
export const RUNNER_KEY_ENV = "AGENTRUN_RUNNER_KEY";
/** The runner's pin of the server: the base64 SHA-256 of the API certificate's SubjectPublicKeyInfo. */
export const RUNNER_SERVER_PIN_ENV = "AGENTRUN_RUNNER_SERVER_PIN";

/** The defaults of the caps and the lease, when the server's environment names none. */
export const RUNNER_MAX_CLAIMS_DEFAULT = 256;
export const RUNNER_MAX_LIVE_DEFAULT = 64;
export const RUNNER_REMOTE_LEASE_DEFAULT_MS = 30_000;

/** The header a run-scoped call carries its claim token in. The runner key goes as `Authorization: Bearer <key>`. */
export const CLAIM_TOKEN_HEADER = "agentrun-claim-token";
/** The header every call after hello names its runner in. */
export const RUNNER_NAME_HEADER = "agentrun-runner";
/** The API's path prefix. */
export const RUNNER_API_PREFIX = "/v2/runner";
