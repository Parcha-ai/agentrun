// The server's proofs to its runners (a live viewer's request, a relayed dial) signed with Ed25519: the server holds the
// private key (AGENTRUN_RELAY_SIGNING_KEY), and a runner holds the public key alone (AGENTRUN_RELAY_PUBLIC_KEY), so a
// runner can check the server's proofs and forge none for another runner. A runner with the public key takes the signed
// proof alone, never the HMAC under a key derived from the seal key; a runner without it keeps the HMAC, and a server with
// the signing key sends both, so old and new runners take the same requests while a deploy rolls out.
import assert from "node:assert/strict";
import { createPrivateKey, generateKeyPairSync, randomBytes } from "node:crypto";
import { test } from "node:test";
import {
  LIVE_PROOF_HEADER, LIVE_SIGNATURE_HEADER, liveForRun, liveProof, liveProofHeaders, liveReachOf, liveRunKeyOf, provenFor,
  reachForRun, RELAY_PROOF_MS, RELAY_PUBLIC_KEY_ENV, RELAY_SIGNING_KEY_ENV, relayCheckOf, relayKeyOf, relayProof,
  relayProofHeaders, relayProofs, RelayKeyRefused, runnerLiveOf,
} from "../dist/live-reach.js";
import { RUN_SECRETS } from "../dist/run-secrets.js";
import { checkRunnerEnv } from "../dist/runner/runner-check.js";
import { SECRET_NAMES } from "../dist/secrets.js";

/** A test seal key, no real one. */
const SEAL = randomBytes(32);
/** A test Ed25519 pair as an operator makes one: the private key PKCS#8 PEM, the public key SPKI PEM. */
const pairOf = () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { signing: privateKey.export({ type: "pkcs8", format: "pem" }), verifying: publicKey.export({ type: "spki", format: "pem" }) };
};
const PAIR = pairOf();
const OTHER = pairOf();
const HOST = "runner-1";

/** The server's reach with the signing key (or without: `signing` null) and the runner's live address with the
 *  public key (or without), both for run `run`. */
const serverFor = (run, signing = PAIR.signing) => reachForRun(liveReachOf({ AGENTRUN_RUNNER_HOSTS: HOST, ...(signing ? { [RELAY_SIGNING_KEY_ENV]: signing } : {}) }, SEAL), run);
const runnerFor = (run, verifying = PAIR.verifying) => liveForRun(runnerLiveOf({ AGENTRUN_RUNNER_LIVE_HOST: HOST, ...(verifying ? { [RELAY_PUBLIC_KEY_ENV]: verifying } : {}) }, SEAL), run);
const req = (headers) => ({ headers });
const NOW = 1_800_000_000_000;

test("a runner with the public key takes the server's Ed25519 proof for its run's viewer", () => {
  const headers = liveProofHeaders(serverFor("run-1"), "viewer-1", NOW);
  assert.match(headers[LIVE_SIGNATURE_HEADER], /^\d+\.[0-9a-f]{128}$/, "the signed proof: its time and the signature, lower-case hex");
  assert.equal(provenFor(req(headers), runnerFor("run-1"), "viewer-1", NOW), true);
  assert.equal(provenFor(req({ [LIVE_SIGNATURE_HEADER]: headers[LIVE_SIGNATURE_HEADER] }), runnerFor("run-1"), "viewer-1", NOW), true, "the signed proof alone");
});

test("a runner with the public key refuses an HMAC proof, even one made with the seal key the runners used to share", () => {
  const hmac = { [LIVE_PROOF_HEADER]: liveProof(serverFor("run-1"), "viewer-1", NOW) };
  assert.equal(provenFor(req(hmac), runnerFor("run-1", null), "viewer-1", NOW), true, "the same proof opens an old runner");
  assert.equal(provenFor(req(hmac), runnerFor("run-1"), "viewer-1", NOW), false, "a new runner takes no HMAC proof");
  const relayTo = { tokenSha256: "a".repeat(64), runner: "runner-a", incarnation: "inc-a" };
  const forged = { [LIVE_PROOF_HEADER]: relayProof(relayKeyOf(SEAL), relayTo, NOW) };
  assert.equal(relayProofs(relayCheckOf({}, SEAL), () => NOW)(req(forged), relayTo), true, "an old runner takes it");
  assert.equal(relayProofs(relayCheckOf({ [RELAY_PUBLIC_KEY_ENV]: PAIR.verifying }, SEAL), () => NOW)(req(forged), relayTo), false, "a new runner does not");
});

test("a signed proof opens nothing but what it names: another viewer, another run, another time, a stale time or a changed signature are refused", () => {
  const signed = liveProofHeaders(serverFor("run-1"), "viewer-1", NOW)[LIVE_SIGNATURE_HEADER];
  const [at, signature] = signed.split(".");
  const runner = runnerFor("run-1");
  assert.equal(provenFor(req({ [LIVE_SIGNATURE_HEADER]: signed }), runner, "viewer-2", NOW), false, "another viewer");
  assert.equal(provenFor(req({ [LIVE_SIGNATURE_HEADER]: signed }), runnerFor("run-2"), "viewer-1", NOW), false, "another run");
  assert.equal(provenFor(req({ [LIVE_SIGNATURE_HEADER]: `${Number(at) + 1}.${signature}` }), runner, "viewer-1", NOW), false, "another time under the same signature");
  assert.equal(provenFor(req({ [LIVE_SIGNATURE_HEADER]: signed }), runner, "viewer-1", NOW + 120_000), false, "a stale proof");
  const flipped = `${at}.${signature.slice(0, -1)}${signature.at(-1) === "0" ? "1" : "0"}`;
  assert.equal(provenFor(req({ [LIVE_SIGNATURE_HEADER]: flipped }), runner, "viewer-1", NOW), false, "a changed signature");
  assert.equal(provenFor(req({ [LIVE_SIGNATURE_HEADER]: `${at}.${signature.toUpperCase()}` }), runner, "viewer-1", NOW), false, "the signature in upper case: one spelling only");
  const unscoped = liveProofHeaders(liveReachOf({ [RELAY_SIGNING_KEY_ENV]: PAIR.signing }, SEAL), "viewer-1", NOW);
  assert.equal(provenFor(req(unscoped), runner, "viewer-1", NOW), false, "a proof signed for no run opens no run's viewer");
});

test("a proof signed with another key is refused", () => {
  const theirs = liveProofHeaders(serverFor("run-1", OTHER.signing), "viewer-1", NOW);
  assert.equal(provenFor(req(theirs), runnerFor("run-1"), "viewer-1", NOW), false);
  const to = { tokenSha256: "b".repeat(64), runner: "runner-a", incarnation: "inc-a" };
  const relay = relayProofHeaders(liveReachOf({ [RELAY_SIGNING_KEY_ENV]: OTHER.signing }, SEAL), to, NOW);
  assert.equal(relayProofs(relayCheckOf({ [RELAY_PUBLIC_KEY_ENV]: PAIR.verifying }, SEAL), () => NOW)(req(relay), to), false);
});

test("old and new runners side by side: a server with the signing key sends both proofs and each runner takes its own; a server without it sends the HMAC alone, which a new runner refuses", () => {
  const both = liveProofHeaders(serverFor("run-1"), "viewer-1", NOW);
  assert.deepEqual(Object.keys(both).sort(), [LIVE_PROOF_HEADER, LIVE_SIGNATURE_HEADER].sort());
  assert.equal(provenFor(req(both), runnerFor("run-1", null), "viewer-1", NOW), true, "an old runner, by the HMAC");
  assert.equal(provenFor(req(both), runnerFor("run-1"), "viewer-1", NOW), true, "a new runner, by the signature");
  const hmacOnly = liveProofHeaders(serverFor("run-1", null), "viewer-1", NOW);
  assert.deepEqual(Object.keys(hmacOnly), [LIVE_PROOF_HEADER], "no signing key: the HMAC alone");
  assert.equal(provenFor(req(hmacOnly), runnerFor("run-1", null), "viewer-1", NOW), true, "an old runner");
  assert.equal(provenFor(req(hmacOnly), runnerFor("run-1"), "viewer-1", NOW), false, "a new runner");

  const to = { tokenSha256: "c".repeat(64), runner: "runner-a", incarnation: "inc-a" };
  const relayBoth = relayProofHeaders(liveReachOf({ [RELAY_SIGNING_KEY_ENV]: PAIR.signing }, SEAL), to, NOW);
  assert.equal(relayProofs(relayCheckOf({}, SEAL), () => NOW)(req(relayBoth), to), true, "an old runner's relay");
  const fresh = relayProofs(relayCheckOf({ [RELAY_PUBLIC_KEY_ENV]: PAIR.verifying }, SEAL), () => NOW);
  assert.equal(fresh(req(relayBoth), to), true, "a new runner's relay");
  assert.equal(fresh(req(relayBoth), to), false, "and once only");
  assert.equal(fresh(req(relayProofHeaders(liveReachOf({ [RELAY_SIGNING_KEY_ENV]: PAIR.signing }, SEAL), to, NOW - 1)), { ...to, runner: "runner-b" }), false, "for another runner");
  assert.equal(fresh(req(relayProofHeaders(liveReachOf({ [RELAY_SIGNING_KEY_ENV]: PAIR.signing }, SEAL), to, NOW - RELAY_PROOF_MS - 1)), to), false, "past its window");
});

test("a runner holds no signing material: its proof check is the public key alone, it reads no signing key, and refuses a private key given as the public one", () => {
  const runner = runnerLiveOf({ AGENTRUN_RUNNER_LIVE_HOST: HOST, [RELAY_PUBLIC_KEY_ENV]: PAIR.verifying, [RELAY_SIGNING_KEY_ENV]: PAIR.signing }, SEAL);
  assert.equal(runner.key, undefined, "no HMAC key derived from the seal key");
  assert.equal(runner.publicKey.type, "public");
  const own = liveForRun(runner, "run-1");
  assert.equal(own.key, undefined);
  assert.equal(own.publicKey.type, "public");
  assert.equal(relayCheckOf({ [RELAY_PUBLIC_KEY_ENV]: PAIR.verifying }, SEAL).key, undefined, "the relay's check: no HMAC key");
  const old = runnerLiveOf({ AGENTRUN_RUNNER_LIVE_HOST: HOST, [RELAY_SIGNING_KEY_ENV]: PAIR.signing }, SEAL);
  assert.equal(old.publicKey, undefined, "a runner reads no signing key: without the public key it keeps the HMAC");
  for (const value of Object.values(old)) assert.ok(!(value?.type === "private"), "no private key on the runner");
  assert.throws(() => runnerLiveOf({ AGENTRUN_RUNNER_LIVE_HOST: HOST, [RELAY_PUBLIC_KEY_ENV]: PAIR.signing }, SEAL), (error) => error instanceof RelayKeyRefused && /AGENTRUN_RELAY_PUBLIC_KEY is a private key/.test(error.message) && !error.message.includes("PRIVATE KEY-----"));
  assert.throws(() => relayCheckOf({ [RELAY_PUBLIC_KEY_ENV]: "not a key" }, SEAL), (error) => error instanceof RelayKeyRefused && /AGENTRUN_RELAY_PUBLIC_KEY/.test(error.message));
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "pem" });
  assert.throws(() => relayCheckOf({ [RELAY_PUBLIC_KEY_ENV]: rsa }, SEAL), (error) => error instanceof RelayKeyRefused && /not an Ed25519 key \(rsa\)/.test(error.message));
});

test("the signing key is the server's own: on the launcher's secret list, never a run's, flagged on a runner, and refused when it is no Ed25519 private key", async () => {
  assert.ok(SECRET_NAMES.includes(RELAY_SIGNING_KEY_ENV), "the launcher keeps it out of the environment");
  assert.ok(!RUN_SECRETS.includes(RELAY_SIGNING_KEY_ENV), "no run is handed it");
  assert.ok(!SECRET_NAMES.includes(RELAY_PUBLIC_KEY_ENV), "the public key is no secret");
  const check = (env) => checkRunnerEnv({ env, read: (name) => env[name], answers: async () => true, dataDir: "/nonexistent-agentrun-check" });
  const rows = await check({ [RELAY_SIGNING_KEY_ENV]: PAIR.signing, [RELAY_PUBLIC_KEY_ENV]: PAIR.verifying });
  assert.deepEqual(rows.filter((row) => row.name === RELAY_SIGNING_KEY_ENV).map((row) => row.state), ["warn"], JSON.stringify(rows));
  assert.deepEqual(rows.filter((row) => row.name === RELAY_PUBLIC_KEY_ENV).map((row) => row.state), ["ok"], JSON.stringify(rows));
  const bad = await check({ [RELAY_PUBLIC_KEY_ENV]: PAIR.signing });
  assert.ok(!JSON.stringify(bad).includes("PRIVATE KEY-----"), "the check prints no key");
  assert.deepEqual(bad.filter((row) => row.name === RELAY_PUBLIC_KEY_ENV).map((row) => row.state), ["bad"], JSON.stringify(bad));
  assert.throws(() => liveReachOf({ [RELAY_SIGNING_KEY_ENV]: PAIR.verifying }, SEAL), (error) => error instanceof RelayKeyRefused && /AGENTRUN_RELAY_SIGNING_KEY is not a private key/.test(error.message));
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
  assert.throws(() => liveReachOf({ [RELAY_SIGNING_KEY_ENV]: rsa }, SEAL), (error) => error instanceof RelayKeyRefused && /not an Ed25519 key \(rsa\)/.test(error.message) && !error.message.includes("-----"));
  assert.equal(createPrivateKey(PAIR.signing).asymmetricKeyType, "ed25519", "the test's own key is one");
});

test("the per-run live-view key is the server's to derive from the seal key alone: one per run, the key a run's proof is made under", () => {
  const one = liveRunKeyOf(SEAL, "run-1");
  assert.deepEqual(one, serverFor("run-1").key, "the key reachForRun proves run-1's viewers under");
  assert.notDeepEqual(one, liveRunKeyOf(SEAL, "run-2"));
  assert.notDeepEqual(one, liveRunKeyOf(randomBytes(32), "run-1"));
  assert.equal(provenFor(req({ [LIVE_PROOF_HEADER]: liveProof({ key: one }, "viewer-1", NOW) }), { key: one }, "viewer-1", NOW), true, "an old runner handed it checks run-1's proofs");
});
