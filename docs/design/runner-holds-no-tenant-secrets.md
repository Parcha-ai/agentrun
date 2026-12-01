# Design: the runner holds no tenant-wide secret

- Status: accepted 2026-12-01, being built (phases 1 and 2, plus the Archil and MCP proxies). Decisions in section 0.
- Base: main at 248b529bd. Paths are under `packages/serve/src/` unless they say otherwise.
- Scope: a runner that serves more than one tenant (a hosted or shared server). A single-process local server
  (`both`) keeps today's behaviour.
- This is a design, not a vulnerability report. Operator-specific rollout details live with the operator.

## 0. Decisions (2026-12-01)

These override the options in section 11 wherever the two differ.

| Id | Decision |
|---|---|
| D1 | **Static runner key.** The server holds only sha256 hashes. Every run-scoped route also needs a per-claim token. The API is on a private port that refuses sources outside `AGENTRUN_RUNNER_HOSTS`. Claims per key are capped. |
| D2 | **One server.** The server takes an exclusive owner lock on the store (`server.ts:1585-1609`), so it can't run as two instances. A redeploy is a lock handoff. Remote runners retry renew and commit with backoff inside the 30 s lease. Measure the handoff gap on staging; if it exceeds 15 s, raise the remote lease (`AGENTRUN_RUNNER_REMOTE_LEASE_MS`, default 30000). |
| D3 | **Phase 3 deferred.** The computer and browser vendor keys (Daytona, Modal, Orgo, Render, Groundbox, Agent37, Browserbase, Kernel) stay on the runner for now. |
| D3a | **Archil goes through the server**, not phase 3. Every Mode 2 file and exec call needs Archil's account key (`workspace/archil-claim.ts:8-9`, `archil-disk.ts`). The server holds the key and serves claim-scoped disk and exec routes for the claim's own disk only. The runner never holds `ARCHIL_API_KEY`. |
| D4 | **Seal key rotation deferred** to a later change. |
| D5 | **Server-side MCP proxy.** MCP and connected-account credentials (including the Composio header) never reach the runner. The runner gives each harness a loopback MCP forwarder. The forwarder relays to `POST /v2/runner/claims/{run}/mcp/{server}`, and the server injects the credential for the claim's agent only. The envelope carries no MCP credential. |
| D6 | **TLS with a pinned key.** The runner API serves TLS from `AGENTRUN_RUNNER_TLS_KEY` and `AGENTRUN_RUNNER_TLS_CERT`, a self-signed certificate the operator issues. Runners pin the sha256 of the server's SubjectPublicKeyInfo (`AGENTRUN_RUNNER_SERVER_PIN`, base64), so the certificate can be reissued with the same key. No CA is involved. |
| D7 | **No stopgap.** The runner's database role is dropped, not scoped down. |

Environment names, fixed for every repository that sets them:

| Holder | Name | Secret | Meaning |
|---|---|---|---|
| server | `AGENTRUN_RUNNER_API` | no | `on` serves the runner API |
| server | `AGENTRUN_RUNNER_API_PORT` | no | default `8788` |
| server | `AGENTRUN_RUNNER_KEY_HASHES` | no | comma-separated sha256 hex of the accepted runner keys (two during rotation) |
| server | `AGENTRUN_RUNNER_TLS_KEY` | yes | PEM private key of the API's certificate |
| server | `AGENTRUN_RUNNER_TLS_CERT` | no | PEM self-signed certificate |
| server | `AGENTRUN_RELAY_SIGNING_KEY` | yes | Ed25519 private key (PKCS#8 PEM) that signs dial and live-view proofs |
| server | `AGENTRUN_RUNNER_MAX_CLAIMS`, `AGENTRUN_RUNNER_MAX_LIVE` | no | the caps from section 4.2 |
| runner | `AGENTRUN_RUNNER_SERVER_URL` | no | `https://<server private host>:8788`; when set, the runner runs in remote mode |
| runner | `AGENTRUN_RUNNER_KEY` | yes | the runner key |
| runner | `AGENTRUN_RUNNER_SERVER_PIN` | no | base64 sha256 of the server certificate's SPKI |
| runner | `AGENTRUN_RELAY_PUBLIC_KEY` | no | Ed25519 public key (SPKI PEM) |

In remote mode the runner refuses to start, in words, when any of these is set: `AGENTRUN_STORE_URL`,
`AGENTRUN_SEAL_KEY` or `ARCHIL_API_KEY`.

## 1. Related work

No open change moves the seal key or the store URL off the runner. The open hardening keeps both on the runner and
protects or redacts them, and none of it conflicts with this design:

| PR | What it does | Relation |
|---|---|---|
| 4455, browser vendor keys stay on the runner | Browserbase and Kernel keys move from the run's process to the runner | Moves keys toward the runner, which still unseals with the seal key. Phase 3 here moves them on to the server. |
| 4465, run child env allowlist | Builds the child's env from an allowlist instead of a denylist | Hardening; both secrets stay in the runner's memory. |
| 4469, non-dumpable node, sh and tini | Keeps same-uid processes out of the runner's memory | Hardening; same. |
| 4457, 4468, 4472 (stacked) | Cut held values, including the store URL password and Archil keys, from model requests, Mode 2 files and transcripts | Redaction only. Section 4.5 changes where the redaction set comes from. |

`docs/multi-tenant-runners.md:17,25` assumes "the operator, the runner's image and the store are trusted" and that
"store URL, seal key and API token stay in the runner". This design removes that assumption for the store URL and
the seal key.

## 2. Goal, threat model and non-goals

**Goal.** A fully compromised runner, or any run on it, leaks only the runs that runner holds. It never leaks every
tenant's data or every sealed credential.

**Attacker.** Code running as the runner's uid: a harness, a plugin, a hook, or a runner bug. When the operator runs
runs as the runner's own user (`AGENTRUN_RUN_USER=same`), every run is this attacker. The attacker reads anything the
runner process holds: its env, its secrets pipe, its memory and its disk.

**Today the attacker gets:**

- `AGENTRUN_STORE_URL`. A runner's store role needs DML on most tables, and Postgres has no row scope for "the runs
  this runner claims". So that is every tenant's runs, journals, agents, triggers and sealed rows, with write access.
- `AGENTRUN_SEAL_KEY`: one AES-256-GCM key that opens every sealed column (`store/seal.ts:21-38`). It is also kept on
  disk under `<data>/seal/`. It carries no key id, so it cannot be rotated (`sealing.ts:9-21`).
- Every tenant's plaintext secrets, in the runner's heap. `runner/store-secrets.ts:163-183` unseals every sealed row
  of every tenant on every claim, to build the redaction set.
- The relay and live-view proof key, `HKDF(sealKey)` (`live-reach.ts:36,192`). With it the attacker can forge
  server-to-runner proofs for any runner.

**After this design the attacker gets:**

- The runs this runner holds while it is compromised: their journals and their own unsealed material (model key,
  tool keys, the claiming agent's MCP credentials).
- The runs the runner claims during the compromise, capped (section 4.2).
- A runner key that works only from the private network (section 4.2).
- Until phase 3, the computer and browser vendor account keys (section 4.10).

It no longer gets any database credential, the seal key, other tenants' sealed rows, or past runs.

**Non-goals.**

- A per-run uid (`AGENTRUN_RUN_USER=slot`, already built; the platform must allow it).
- The operator's cloud identity on the runner, and where that identity can be used from.
- Vendor keys handed to runs on purpose (Parallel, TypeSafe, monid). A broker is separate work.

## 3. Today, in one view

```text
runner process (uid U)                                     store (Postgres)
  holds: STORE_URL (runner role), SEAL_KEY,                  <-- runner: pg pool of 10 (store/open.ts:32), DML
         ARCHIL, DAYTONA, MODAL, ORGO, RENDER, GROUNDBOX,    <-- server: owner role
         AGENT37, BROWSERBASE, COMPOSIO, MONID, PARALLEL, TYPESAFE
  boot:  bootSealKey (runner/main.ts:341) checks the fingerprint
  loop:  claimMany ... FOR UPDATE SKIP LOCKED (store/sqlite/store.ts:3020-3063), renew 10 s, lease 30 s
  claim: claimSecrets, openRunModelKey, mcpForClaim, archilClaim ... unseal locally
         storeSecrets = unseal(store.sealedSecrets.all())   <-- EVERY tenant
  child: fd 3 secrets, fd 4 channel -> STORE_CALLS (30, claim-checked) + Held (~30)
server --HTTP, HMAC proof under HKDF(seal key)--> runner relay / live view
```

The seam this design needs already exists:

- The run child reaches the store only through a claim-scoped allowlist (`runner/run-child-host.ts:505-538`,
  `STORE_CALLS`).
- That allowlist is checked by `ownRun`, `ownClaim`, `ownAgent` and `agentQuery` (`:426-438`), and answers are
  filtered at `:440-497`.
- The child reaches seal-backed operations only through `Held` (`runner/held.ts`).

The design moves that boundary out of the runner and onto the server, one hop further.

## 4. Target design

### 4.1 Shape

```text
runner process (uid U)                                server (role server)                    store
  holds: RUNNER_KEY, SERVER_URL,                        holds SEAL_KEY, STORE_URL (owner),
         RELAY_PUBLIC_KEY,                              ARCHIL key, relay SIGNING key
         vendor computer keys (until phase 3)           runner API on its own private port
  no STORE_URL, no SEAL_KEY, no pg client               (source must be in AGENTRUN_RUNNER_HOSTS)

  boot     GET  /v2/runner/hello           [runner key]  -> schema floor, runner id, caps
  poll     POST /v2/runner/claims:wait     [runner key]  -> [{run, epoch, claimToken, launch, envelope}]
                                                            server: claimMany (same SQL, same txn)
                                                                    runs.claim_token_hash = sha256(token)
                                                                    envelope = unseal THIS run's material
  renew    POST /v2/runner/claims:renew    [runner key + claim tokens]   (every 10 s, lease 30 s)
  per run  /v2/runner/claims/{run}/...     [runner key + claim token, checked against epoch and lease]
             store/{call}       the STORE_CALLS table, same checks, now on the server
             journal:commit     fenced on epoch inside one server transaction
             commands?wait=20s  long poll, woken by the server's in-process bus
             sealed/{kind}      server seals and writes (MCP refresh, sign-in, ChatGPT renewal, viewer
                                token, harness key, handed launch); the row must belong to the claim's agent
             runs               child runs (audit shadow, promotion replay, reopen, reseed), same agent only
             archil:mount       per-claim mount credential, minted by the server
  release  POST /v2/runner/claims/{run}:release
  child    unchanged: fd 3 secrets (from the envelope), fd 4 channel -> runner -> runner API

  server --HTTP, Ed25519-signed proof--> runner relay / live view   (runner holds only the public key)
```

### 4.2 Credentials

| Credential | Holder | Lifetime | Reaches | Stored |
|---|---|---|---|---|
| Runner key `AGENTRUN_RUNNER_KEY` (32 random bytes) | runner | rotated by hand; two accepted at once | `hello`, `claims:wait`, `claims:renew`. Anything run-scoped also needs a claim token. | Operator's secret store. The server keeps only `sha256`, in `AGENTRUN_RUNNER_KEY_HASHES`. |
| Claim token (32 random bytes) | runner, never the child | until the lease ends, the epoch changes or the claim is released | one run at one epoch | `sha256` on `runs.claim_token_hash`, written in the claim transaction |
| Relay public key `AGENTRUN_RELAY_PUBLIC_KEY` | runner | rotated with the signing key | verifies server proofs only | not secret |
| Relay signing key (Ed25519) | server | rotated by hand | signs dial and live-view proofs | server only |

Rules:

- **When a claim token is valid.** All of these hold, on the DB clock:
  - `runs.id = run`
  - `runs.epoch = epoch`
  - `runs.runner = runner`
  - `runs.claim_token_hash = sha256(token)`
  - `runs.claimed_until > now()`

  Any reclaim bumps `epoch`, so revocation comes free. That includes a reclaim by a legacy runner, which is what
  makes mixed versions safe (section 8).
- **Claim cap.** The server limits claims and live runners:
  - It refuses `claims:wait` above `min(declared free slots, AGENTRUN_RUNNER_MAX_CLAIMS)` per runner.
  - It refuses `hello` once a runner key has `AGENTRUN_RUNNER_MAX_LIVE` live runners.
  - Each refusal is logged and counted, so the operator can alert on it.

  This bounds an attacker holding the runner key to about one runner's worth of claims.
- **Private network only.** The runner API listens on its own port, never on the public edge. It refuses any source
  outside `AGENTRUN_RUNNER_HOSTS`, the allowlist the server already uses for dialling runners. A runner key copied
  off the private network is useless.
- **The child never sees** the runner key or a claim token. It keeps talking to the runner over fd 4.

### 4.3 Runner API surface

The runner-to-server leg carries data only (JSON). The fd 4 channel passes function, Workspace and AbortSignal
handles by reference; those stay on the runner side.

| Group | Endpoint | Server-side check | Replaces on the runner |
|---|---|---|---|
| runner | `GET hello` | runner key, schema floor | `bootSealKey`, `watchFloor` (`runner/main.ts:341,442-489`), `runners.put` |
| runner | `POST claims:wait` | runner key, cap | `runs.claimMany`, `claimable`, `claim` (`runner/runner.ts:1374,1480,1496`) |
| runner | `POST claims:renew` | runner key, plus each claim token | `renewMany` (`runner/runner.ts:649,714`), `runners.renew` |
| claim | `POST {run}:release` | token | `store.release` (`runner/runner.ts:1312`) |
| claim | `GET {run}/envelope` | token | `claimSecrets`, `openRunModelKey`, `openRunKeys`, `mcpForClaim`, `githubAppAccess`, `openHarnessKeys`, `openAccount`, `openCalendar`, sign-ins, ChatGPT plan (section 4.4) |
| claim | `POST {run}/store/{call}` | the STORE_CALLS table: `ownRun`, `ownClaim`, `ownAgent`, `agentQuery`, `ownRunOrShadow`, plus `answerBound`, `settingReadable` | `storeCall` (`runner/run-child-host.ts:547-567`), and the runner's own `runs.update`, `settings.*`, `live.*`, `computerLedger.book`, `mcp.pin/stamp` |
| claim | `POST {run}/journal:{commit,stage,mintId,read}` | token; epoch fence in one transaction | `store.journal(claim)` (`store/store.ts:679-694`), `journalTarget` (`runner/run-child-host.ts:591-620`) |
| claim | `GET {run}/commands?after=&wait=`, `POST {run}/commands/{id}:{take,retry}` | token | `commands`, `commandsOf`, `take`, `retry`, `watchCommands` |
| claim | `PUT {run}/sealed/{kind}` | token; target row belongs to the claim's agent or workspace | `mcp-store.ts:158`, `chatgpt-plan.ts:463`, `harness-keys.ts:328`, `sign-ins-store.ts:62,72`, `computer-live.ts:683`, `browser-live.ts:67`, `sealHandedLaunch` (`store/seal.ts:156`) |
| claim | `POST {run}/runs` | token; the new run's agent is the claim's agent, or its shadow | `runs.create` (`audit.ts:282`, `promotion.ts:1157`), `runs.reopen`, `reseedLearning`, `store.command` |
| claim | `POST {run}/archil:mount` | token | `archilClaim` (`workspace/archil-key.ts:36`); the account key leaves the runner |
| claim | `POST {run}/archil:open`, `{run}/archil/{call}`, `{run}/archil:{revoke,inherit}`, `{run}/census` | token; the disk named is the claim's own (run-disk.ts rules, resolved on the server) | `ArchilDisk` file API and exec (`archil-disk.ts`), the mount credential's remove and take-on, the run's census (`run-census.ts`) |
| claim | `POST {run}/mcp:{open,check,fresh}`, `{run}/mcp/{server}` | token; the server is granted to the claim's agent, and each JSON-RPC message is a pinned tool's call or the session's own (its pin) | `mcpForClaim` (`runner/mcp-claim.ts`): pin, credentials, OAuth refresh and re-seal; each Streamable HTTP request, the credential added and the answer cut on the server (D5) |

That is about 25 routes. Every claim route goes through one shared `claimScope` table, so a route with no entry is
refused (section 9, T2).

### 4.4 The envelope

The server builds the envelope with the code the runner runs today, moved to the server role. It holds only this
claim's material:

- the run's tool keys, scoped by `keysFor` and `needsOf` (`run-secrets.ts:51,71`);
- the run's model key (from `run_launch.sealed`) or the gateway key;
- the decision keys, while they are still handed to runs;
- the claiming agent's MCP credentials, and a GitHub App access token (minted, short-lived);
- harness keys, sign-in pointers, and the email and calendar account of the run's agent;
- the per-run live-view HMAC (`live-reach.ts:139`), derived on the server;
- the redaction seed set (section 4.5).

The runner keeps the envelope in memory for the life of the claim and drops it on release. A value that refreshes
mid-run (an OAuth refresh, a ChatGPT renewal) goes back through `sealed/{kind}`, and the server returns the new
value.

### 4.5 Redaction without the whole store

The runner never sees other tenants' secrets, so its own output cannot carry them. Its redaction set becomes:

- the envelope's values;
- the runner's own vendor keys (until phase 3);
- the runner key and the claim tokens.

The server keeps a second pass for what it stores. It cuts journal commits against its full set, which it can build
because it already holds the seal key. That keeps today's guarantee for persisted data. PRs 4457, 4468 and 4472 keep
working: they read "the runner's held values", which now come from the envelope.

### 4.6 Relay and live-view proofs

Today the server proves itself to runners with a symmetric HMAC under `HKDF(sealKey)`. This becomes Ed25519: the
server signs, and runners verify with `AGENTRUN_RELAY_PUBLIC_KEY`. A compromised runner can then no longer forge
proofs to other runners.

- Files: `live-reach.ts:36,192`, `dial-relay.ts:205`.
- The rendezvous rows (`runners`, `mintedTokens`) are written by the server through `hello` and `renew`.

### 4.7 Readiness and `runner --check`

In remote mode, `runner --check` passes when all of these hold:

- `hello` answers;
- the runner key is accepted;
- the schema floor is met;
- the relay public key parses.

It no longer opens a store or checks a seal-key fingerprint (`runner/runner-check.ts:237-277`).

Remote mode refuses to start, in words, when `AGENTRUN_SEAL_KEY` or `AGENTRUN_STORE_URL` is present. A mixed
configuration is then a loud failure instead of a silent leak.

### 4.8 Work that moves to the server role

| Work | Today | After |
|---|---|---|
| Computer janitor | runner; `runs.list` across all runs | server |
| Runner census | runner, using the seal key (`runner/main.ts:374`) | server |
| Ended-scratch sweep | runner, local disk | stays on the runner (needs no store) |
| Presence and `keptElsewhere` | runner writes `runners` rows | server writes them on `hello` and `renew` |
| Learning deadlines | runner | through `store/{call}`, checked by `ownAgent` |

### 4.9 Transport

HTTP/1.1 with keep-alive and JSON, on the private network, like today's server-to-runner traffic. TLS on this hop is
open decision D6.

### 4.10 What stays on the runner after each phase

| Secret | Phases 1-2 | Phase 3 | Why it matters |
|---|---|---|---|
| store URL, seal key | gone | gone | every tenant's data |
| `ARCHIL_API_KEY` | gone (the server mints a per-claim mount) | gone | opens every disk |
| Daytona, Modal, Orgo, Render, Groundbox, Agent37 | stay | go through a server computer proxy, or a vendor-scoped key | the account key reaches every tenant's boxes on the vendor's side |
| Browserbase, Kernel (after 4455) | stay | go through the server, by the same proxy | every tenant's browser sessions |
| `COMPOSIO_API_KEY` | stays | goes through a server MCP relay | every tenant's connected accounts at the vendor |
| monid, Parallel, TypeSafe | handed to runs by design | broker (separate work) | check whether each vendor account lists every tenant's activity |
| runner key | new | stays | private network only; claims capped |

**The goal holds only after phase 3.** Phases 1 and 2 remove the two widest secrets: all stored data, and every
sealed credential, past and future. Until phase 3, the computer and browser account keys still reach other tenants'
boxes and sessions on the vendors' side while those are live.

## 5. Code shape

All under `packages/serve/src/`.

**New on the server side, `runner-api/`:**

- `routes.ts`: the router on the private port.
- `auth.ts`: runner key and claim token checks, and the source CIDR check.
- `claim-scope.ts`: moved from `runner/run-child-host.ts:426-497`. One table serves both the fd 4 channel and the
  API.
- `envelope.ts`: the claim-secrets, mcp-claim, archil-claim and harness-keys openers, running on the server.
- `sealed-writes.ts`, `journal.ts` and `commands.ts`.

**New on the runner side:**

- `runner/runner-port.ts` replaces `runner/store-port.ts`. It is an explicit, data-only interface of about 25
  methods, with two implementations:
  - `LocalRunnerPort` wraps `Store`, for `both` and for local self-hosting.
  - `RemoteRunnerPort` uses `fetch`, and retries inside the lease budget.
- `runner/remote-held.ts`: `Held` over the envelope and `sealed/{kind}`.

**Changes to existing files:**

- `runner/main.ts`: the remote-mode branch. It skips `openRunnerStore` (`:147-169`), `bootSealKey`, the janitor and
  the census. It adds `hello`, and refuses to start when the old secrets are present.
- `runner/store-secrets.ts`: the redaction set comes from the envelope.
- `live-reach.ts`, `dial-relay.ts`: switch to Ed25519.
- `runner/runner-check.ts`: the remote checks.
- `run-secrets.ts` and `runner/main.ts` `RUNNER_ONLY`: add the runner key.
- `launcher/agentrun-serve:46` `SECRETS`: add `AGENTRUN_RUNNER_KEY`.
- Store migration, additive: `runs.claim_token_hash text NULL`.

**Docs:**

- `docs/multi-tenant-runners.md`: the trust assumption at `:25` changes.
- `changes/runner-api.md`: a changes fragment.

**Operator side** (each deployment does this in its own config):

- give the runner `AGENTRUN_RUNNER_KEY` and `AGENTRUN_RUNNER_SERVER_URL`, and stop giving it the store URL, seal key
  and Archil key;
- split the secret sources so the runner cannot read the server's;
- expose the runner API port privately;
- after the soak, drop the runner's database role and its read access to the old secrets.

## 6. Failure modes

| Failure | Behaviour | Mitigation |
|---|---|---|
| Server down or restarting | Renew and commit calls fail. The runner retries with backoff inside the lease budget (30 s lease, renew every 10 s). Once the lease lapses, the claim is lost, the epoch bumps on reclaim, and the existing recovery path resumes the run elsewhere. | Server deploys with no gap (two instances, rolling) or a longer remote lease (open decision D2). This is a new coupling: today's runners don't need the server to be up. |
| Network partition, runner alive | Same as above. Fencing stays on the DB, so a late commit with an old epoch is refused. There is no split brain. | none needed |
| Server bug in claim scope | Cross-tenant read through the API | One table for both channels; the custody matrix (T2); mutants M1-M14 |
| Runner key stolen | Inside the private network: the attacker can act as one runner, up to the cap. Outside it: useless. | Private port and CIDR check; live-runner cap; alerts on `hello` anomalies; rotation with two accepted keys |
| A run on the same uid steals a claim token | Grants that run's own claim only | Accepted by the threat model |
| Mixed versions: a legacy runner on the DB, a remote runner on the API | Both claim through the same SQL. A legacy reclaim bumps the epoch, which kills the remote runner's token. | T9 |
| Old runner image with new config | An old image ignores `AGENTRUN_RUNNER_SERVER_URL` and fails at start, because it has no store URL. That failure is loud. | Deploy order (section 8) |

## 7. Latency and load

- **Network hop.** One extra in-cluster HTTP hop costs about 1-3 ms, plus server handling. Unseal takes
  microseconds.
- **Claim.** `claims:wait` returns the claim and its envelope in one round trip. The long poll wakes on the server's
  queue bus (the server creates the runs), so time to claim should beat today's 1 s DB poll (`RUNNER_POLL_MS`).
  Measure queued-to-claimed p50 and p99 before and after.
- **Journal commits.** The path changes from runner to DB, to runner to server to DB. Measure commit p99, keep it
  under 20 ms, and batch staged entries if needed.
- **DB connections.** The runners' store pools move to the server's pool. Size the server's pool for the runners'
  former peak before cutover.
- **Server CPU.** The server now serves every journal commit. Check it in the staging soak under bulk-run load.

## 8. Rollout (staging first, mixed versions)

| Step | What | Gate |
|---|---|---|
| 1 | A release with the runner API, off unless `AGENTRUN_RUNNER_API=on`. It includes the additive migration, `RemoteRunnerPort`, and Ed25519 proofs, with both proof kinds accepted during the rollout. | CI green: T1-T11, the mutant script, and the Postgres suite |
| 2 | Staging server on the release, API on, private port, runner key hash and relay signing key set. Runners stay legacy. | Legacy runs unaffected for 24 h |
| 3 | Staging runner on the release, with the server URL and runner key. The launcher strips the store URL, seal key and Archil key even while the operator still supplies them. | A probe shows no store URL or seal key in the runner's env, pipe or `<data>/seal`. The e2e set passes: Claude, Codex, Mode 2, desktop dial, live view, MCP OAuth refresh, child runs. Latency is within section 7. |
| 4 | Soak, 7 days | No spike in lost leases; zero claim-scope refusals from real runs |
| 5 | The operator removes the runner's access to the store URL, seal key and Archil key, then rotates and drops the runner DB role | The runner identity's read of the seal key is denied; a connection as the runner role fails |
| 6 | Seal key rotation (section 8.1) | Every sealed row opens under the new key; the old key is destroyed |
| 7 | Production: steps 2-6 | Same gates |
| 8 | Phase 3: proxies for computers, browsers and Composio | Own design note, following section 4.10 |

**Rollback.**

- Before step 5: unset the server URL on the runner, and it falls back to legacy mode. Its secrets are still
  supplied.
- After step 5: restore the access with a config revert.
- Keep step 5 at least 7 days behind step 3.

### 8.1 Seal key rotation (server-only once runners no longer hold the key)

- **Unseal.** Sealed bytes carry no key id today. GCM authenticates, though, so unseal can try each configured key in
  order with no ambiguity: `AGENTRUN_SEAL_KEYS=new,old`. Seal always uses the first key.
- **Re-seal job.** A server job re-seals every row in place, table by table. Rows held by a live claim follow the
  epoch rules.
- **Retire.** Drop the old key and update the `seal_key` fingerprint setting (`seal-key.ts:188-200`).
- **Effort.** About 1-1.5 weeks with tests.
- **Why now.** Rotation was impractical while every runner had to hold both keys.

## 9. Tests (red first) and mutants

Write each test first and watch it fail for the stated reason.

| Id | Test | Red today because |
|---|---|---|
| T1 | e2e: a remote runner process, whose env has no store URL and no seal key, completes a hosted run against an in-process server. Run it on SQLite, then on Postgres (`npm run test:pg`). | no remote mode |
| T2 | Custody matrix. Enumerate every route from the router itself, so a new route fails until it is listed. Call each with: no auth; the runner key only; another run's token; a stale epoch; a lapsed lease; a released claim. All are refused, and the right token passes. | no router |
| T3 | Envelope scoping. Seed two tenants with distinct canary secrets in every sealed table. Tenant A's envelope, the runner's env and its redaction set hold no B canary. | `storeSecrets` unseals all |
| T4 | Redaction. The run's own secret is cut from model requests, files and transcript (the 4457, 4468 and 4472 tests, in remote mode). | regression guard |
| T5 | Remote mode refuses to start with `AGENTRUN_SEAL_KEY` or `AGENTRUN_STORE_URL` set | no remote mode |
| T6 | Relay. An Ed25519 proof verifies. An HKDF-HMAC proof forged with the old key is refused after the switch. The runner holds no signing key. | symmetric key |
| T7 | Sealed writes. An MCP refresh for run A updates only A's agent's row; the same call aimed at B's row is refused. | the runner writes directly |
| T8 | Child runs. A shadow or replay of the claim's agent is allowed; any other agent is refused. | the runner writes directly |
| T9 | Mixed versions. A legacy runner reclaims a lapsed run that a remote runner held. The remote runner's next commit is refused on epoch, with no double commit. | no remote mode |
| T10 | Server outage. If renew fails for less than the lease, the run continues. If it fails for longer, the run is released and resumed elsewhere, and no committed entry is lost. | no remote mode |
| T11 | A source outside `AGENTRUN_RUNNER_HOSTS` is refused | no API |

Also run these existing suites in remote mode through a `store-target` parameter (all in `packages/serve/test/`):

- `runner-claim*`
- `run-custody*`
- `secret-custody`
- `custody-runner-e2e`
- `live-remote-runner`
- `dial-runner-apart`
- `runner-apart-mode2-*`

**Mutants.** Add `scripts/runner-api-mutants.mjs`, shaped like `scripts/spec/receipts-mutants.mjs`. Each mutant
must be killed by the named test, and CI fails if one survives.

| Id | Mutation | Killed by |
|---|---|---|
| M1 | drop `ownRun` from one claim route | T2 |
| M2 | accept a token with a mismatched epoch | T2, T9 |
| M3 | skip `claimed_until > now()` | T2 |
| M4 | accept the runner key alone on a claim route | T2 |
| M5 | build the envelope from `sealedSecrets.all()` | T3 |
| M6 | allow a sealed write without the owner check | T7 |
| M7 | make the source CIDR check always true | T11 |
| M8 | ignore the claim cap | cap test (T2 family) |
| M9 | drop the Archil disk-ownership check | another run's disk is refused |
| M10 | drop the MCP grant check | an ungranted server is refused |
| M11 | send an MCP request before its claim token is checked | another run's token is refused at the MCP routes |
| M12 | hand an MCP answer back uncut | a server that echoes its credential |
| M13 | let an MCP request call a tool its pin does not hold | an unpinned tool is refused |
| M14 | send an MCP request on the credential as opened, unchecked since | a server removed mid-claim is refused |

**Models.** `spec/receipts/Receipts.tla` assumes fenced, atomic commits. Commits stay one server transaction under the
same epoch fence, so the model does not move. Say so in the pull request, as `AGENTS.md` asks.

## 10. Effort

| Part | Estimate |
|---|---|
| Phase 1, server and runner: API, port, remote Held, envelope, sealed writes, redaction, Ed25519, check, janitor move, tests, mutants | 3-4 engineer-weeks |
| Operator configuration: launcher env, secret split, private port, grants | 2-4 days |
| Staging soak | 1 week elapsed |
| Phase 2: remove access, drop the runner role | 2-3 days |
| Seal key rotation | 1-1.5 weeks |
| Phase 3: computer and browser proxy on the server | 2-3 weeks |
| Phase 3: Composio relay | 3-5 days |

## 11. Open decisions

- **D1. Runner auth.**
  - Option A, recommended: a static runner key. It is simple and works for every deployment.
  - Option B: a cloud-issued ID token for the runner's workload identity. It is short-lived and needs no new
    secret, but it ties runner auth to one cloud. The product would then need both A and B.
- **D2. Server coupling.**
  - Option A: run the server with two instances and rolling deploys.
  - Option B: a longer remote lease, for example 90 s, at the cost of slower recovery from a dead runner.
  - Today a server restart does not touch runs.
- **D3. Phase 3 and shared hosting.** Does phase 3 gate enabling shared hosting? Without it, the computer, browser
  and Composio account keys still reach other tenants' vendor-side data.
- **D4. Seal key rotation.** Rotate right after phase 2? Recommended: yes.
- **D5. Claimed tenants' credentials.** A compromised runner still gets the MCP and connected-account credentials of
  the runs it claims, and those are long-lived. Accept that, or follow up with a server-side MCP proxy so these
  credentials never reach the runner?
- **D6. TLS on the runner API hop.** Today the relay is plain HTTP on the pod network.
- **D7. A stopgap.** Shrink the runner role's grants (claim and run tables only) while phase 1 is built? It is worth
  it only if phase 1 slips.
- **D8. Archil exec.** Does Archil serverless exec work with a per-claim mount credential alone? Verify against
  `workspace/archil-claim.ts` before the build. If it does not, exec goes through the server.

## 12. Alternatives considered

- **A scoped DB role only.**
  - Postgres cannot scope rows to "the runs this runner claims" without row-level security keyed on a session
    variable, and the runner sets that variable itself.
  - The role still reaches every claimable run, and the seal key stays on the runner.
  - Useful as a stopgap only.
- **A sealed-handoff helper under its own uid, in the same pod.**
  - It needs the runas capabilities the platform may forbid.
  - It unseals whatever the runner asks for unless it also learns claim scoping. That is this design again, on a
    worse transport.
- **The envelope only, with the runner keeping the DB.**
  - It removes the seal key but leaves DML on every table.
  - That includes rewriting another tenant's agent so it leaks on that tenant's next run.
  - It does not meet the goal.
