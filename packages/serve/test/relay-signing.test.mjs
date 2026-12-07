// The server's proofs to its runners (a live viewer's request, a relayed dial) signed with Ed25519 or ML-DSA-65: the
// server holds the private key (AGENTRUN_RELAY_SIGNING_KEY), and a runner holds public keys alone
// (AGENTRUN_RELAY_PUBLIC_KEY, one or more), so a runner can check the server's proofs and forge none for another runner.
// A runner with public keys takes the signed proof alone, good under any of them, never the HMAC under a key derived from
// the seal key; a runner without them keeps the HMAC, and a server with the signing key sends both, so old and new
// runners take the same requests while a deploy rolls out.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes } from "node:crypto";
import { test } from "node:test";
import {
  LIVE_PROOF_HEADER, LIVE_SIGNATURE_HEADER, liveForRun, liveProof, liveProofHeaders, liveReachOf, liveRunKeyOf,
  MAX_RELAY_PUBLIC_KEYS, provenFor, reachForRun, RELAY_PROOF_MS, RELAY_PUBLIC_KEY_ENV, RELAY_SIGNING_KEY_ENV, relayCheckOf,
  relayKeyOf, relayProof, relayProofHeaders, relayProofs, RelayKeyRefused, runnerLiveOf,
} from "../dist/live-reach.js";
import { RUN_SECRETS } from "../dist/run-secrets.js";
import { checkRunnerEnv } from "../dist/runner/runner-check.js";
import { SECRET_NAMES } from "../dist/secrets.js";

/** A test seal key, no real one. */
const SEAL = randomBytes(32);
/** A test pair (Ed25519 by default) as an operator makes one: the private key PKCS#8 PEM, the public key SPKI PEM. */
const pairOf = (type = "ed25519") => {
  const { privateKey, publicKey } = generateKeyPairSync(type);
  return { signing: privateKey.export({ type: "pkcs8", format: "pem" }), verifying: publicKey.export({ type: "spki", format: "pem" }) };
};
const PAIR = pairOf();
const OTHER = pairOf();
/** An ML-DSA-65 pair, and another. */
const PQ = pairOf("ml-dsa-65");
const PQ_OTHER = pairOf("ml-dsa-65");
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
  assert.deepEqual(runner.publicKeys.map((key) => key.type), ["public"]);
  const own = liveForRun(runner, "run-1");
  assert.equal(own.key, undefined);
  assert.deepEqual(own.publicKeys.map((key) => key.type), ["public"]);
  assert.equal(relayCheckOf({ [RELAY_PUBLIC_KEY_ENV]: PAIR.verifying }, SEAL).key, undefined, "the relay's check: no HMAC key");
  const old = runnerLiveOf({ AGENTRUN_RUNNER_LIVE_HOST: HOST, [RELAY_SIGNING_KEY_ENV]: PAIR.signing }, SEAL);
  assert.equal(old.publicKeys, undefined, "a runner reads no signing key: without the public key it keeps the HMAC");
  for (const value of Object.values(old)) assert.ok(!(value?.type === "private"), "no private key on the runner");
  assert.throws(() => runnerLiveOf({ AGENTRUN_RUNNER_LIVE_HOST: HOST, [RELAY_PUBLIC_KEY_ENV]: PAIR.signing }, SEAL), (error) => error instanceof RelayKeyRefused && /AGENTRUN_RELAY_PUBLIC_KEY is a private key/.test(error.message) && !error.message.includes("PRIVATE KEY-----"));
  assert.throws(() => relayCheckOf({ [RELAY_PUBLIC_KEY_ENV]: "not a key" }, SEAL), (error) => error instanceof RelayKeyRefused && /AGENTRUN_RELAY_PUBLIC_KEY/.test(error.message));
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "pem" });
  assert.throws(() => relayCheckOf({ [RELAY_PUBLIC_KEY_ENV]: rsa }, SEAL), (error) => error instanceof RelayKeyRefused && /AGENTRUN_RELAY_PUBLIC_KEY is not an Ed25519 or ML-DSA-65 key \(rsa\)/.test(error.message));
});

test("the signing key is the server's own: on the launcher's secret list, never a run's, flagged on a runner, and refused when it is no Ed25519 or ML-DSA-65 private key", async () => {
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
  assert.throws(() => liveReachOf({ [RELAY_SIGNING_KEY_ENV]: rsa }, SEAL), (error) => error instanceof RelayKeyRefused && /AGENTRUN_RELAY_SIGNING_KEY is not an Ed25519 or ML-DSA-65 key \(rsa\)/.test(error.message) && !error.message.includes("-----"));
  assert.equal(createPrivateKey(PAIR.signing).asymmetricKeyType, "ed25519", "the test's own key is one");
});

test("the per-run live-view key is the server's to derive from the seal key alone: one per run, the key a run's proof is made under", () => {
  const one = liveRunKeyOf(SEAL, "run-1");
  assert.deepEqual(one, serverFor("run-1").key, "the key reachForRun proves run-1's viewers under");
  assert.notDeepEqual(one, liveRunKeyOf(SEAL, "run-2"));
  assert.notDeepEqual(one, liveRunKeyOf(randomBytes(32), "run-1"));
  assert.equal(provenFor(req({ [LIVE_PROOF_HEADER]: liveProof({ key: one }, "viewer-1", NOW) }), { key: one }, "viewer-1", NOW), true, "an old runner handed it checks run-1's proofs");
});

/** A runner's AGENTRUN_RELAY_PUBLIC_KEY holding `pems`, one after another, as an operator concatenates them. */
const keysOf = (...pems) => pems.join("\n");
const relayRunner = (verifying, now = () => NOW) => relayProofs(relayCheckOf({ [RELAY_PUBLIC_KEY_ENV]: verifying }, SEAL), now);
const relayServer = (signing) => liveReachOf({ [RELAY_SIGNING_KEY_ENV]: signing }, SEAL);

test("an ML-DSA-65 signing key signs the server's proofs end to end: a live viewer's for its run alone, and a relayed dial's once, for its runner, in its window", () => {
  assert.equal(createPrivateKey(PQ.signing).asymmetricKeyType, "ml-dsa-65", "the test's own key is one");
  const headers = liveProofHeaders(serverFor("run-1", PQ.signing), "viewer-1", NOW);
  assert.match(headers[LIVE_SIGNATURE_HEADER], /^\d+\.[0-9a-f]{6618}$/, "a 3309-byte signature, lower-case hex");
  assert.ok(headers[LIVE_PROOF_HEADER], "the HMAC proof beside it, for a runner without the public key");
  const runner = runnerFor("run-1", PQ.verifying);
  assert.equal(provenFor(req(headers), runner, "viewer-1", NOW), true);
  assert.equal(provenFor(req(headers), runner, "viewer-2", NOW), false, "another viewer");
  assert.equal(provenFor(req(headers), runnerFor("run-2", PQ.verifying), "viewer-1", NOW), false, "another run");
  assert.equal(provenFor(req(headers), runner, "viewer-1", NOW + 120_000), false, "a stale proof");
  assert.equal(provenFor(req({ [LIVE_PROOF_HEADER]: headers[LIVE_PROOF_HEADER] }), runner, "viewer-1", NOW), false, "the HMAC proof alone");

  const to = { tokenSha256: "d".repeat(64), runner: "runner-a", incarnation: "inc-a" };
  const relay = relayRunner(PQ.verifying);
  const proof = relayProofHeaders(relayServer(PQ.signing), to, NOW);
  assert.equal(relay(req(proof), { ...to, runner: "runner-b" }), false, "for another runner");
  assert.equal(relay(req(proof), to), true, "for its runner");
  assert.equal(relay(req(proof), to), false, "and once only");
  assert.equal(relay(req(relayProofHeaders(relayServer(PQ.signing), to, NOW - RELAY_PROOF_MS - 1)), to), false, "past its window");
});

test("a proof is good only under a key of its signer: an Ed25519 runner refuses an ML-DSA-65 proof, an ML-DSA-65 runner an Ed25519 one, and another ML-DSA-65 key's proof is refused", () => {
  const ed = liveProofHeaders(serverFor("run-1"), "viewer-1", NOW);
  const pq = liveProofHeaders(serverFor("run-1", PQ.signing), "viewer-1", NOW);
  assert.equal(provenFor(req(pq), runnerFor("run-1"), "viewer-1", NOW), false, "an ML-DSA-65 proof, a runner with the Ed25519 key alone");
  assert.equal(provenFor(req(ed), runnerFor("run-1", PQ.verifying), "viewer-1", NOW), false, "an Ed25519 proof, a runner with the ML-DSA-65 key alone");
  assert.equal(provenFor(req(liveProofHeaders(serverFor("run-1", PQ_OTHER.signing), "viewer-1", NOW)), runnerFor("run-1", PQ.verifying), "viewer-1", NOW), false, "another ML-DSA-65 key");
  const to = { tokenSha256: "e".repeat(64), runner: "runner-a", incarnation: "inc-a" };
  assert.equal(relayRunner(PAIR.verifying)(req(relayProofHeaders(relayServer(PQ.signing), to, NOW)), to), false, "a relay, ML-DSA-65 proof to an Ed25519 runner");
  assert.equal(relayRunner(PQ.verifying)(req(relayProofHeaders(relayServer(PAIR.signing), to, NOW)), to), false, "a relay, Ed25519 proof to an ML-DSA-65 runner");
});

test("the server's key changes with no request refused: runners take the old and the new key, then the server signs with the new, then runners hold the new alone", () => {
  const to = { tokenSha256: "f".repeat(64), runner: "runner-a", incarnation: "inc-a" };
  const steps = [
    { step: "before: Ed25519 on both sides", signing: PAIR.signing, verifying: PAIR.verifying },
    { step: "runners take both keys, the server still signs with the old", signing: PAIR.signing, verifying: keysOf(PAIR.verifying, PQ.verifying) },
    { step: "the server signs with the new key", signing: PQ.signing, verifying: keysOf(PAIR.verifying, PQ.verifying) },
    { step: "runners hold the new key alone", signing: PQ.signing, verifying: PQ.verifying },
  ];
  for (const { step, signing, verifying } of steps) {
    assert.equal(provenFor(req(liveProofHeaders(serverFor("run-1", signing), "viewer-1", NOW)), runnerFor("run-1", verifying), "viewer-1", NOW), true, `${step}: a live viewer`);
    assert.equal(relayRunner(verifying)(req(relayProofHeaders(relayServer(signing), to, NOW)), to), true, `${step}: a relayed dial`);
  }
  // Either order, and a runner of both keys still refuses a third key's proof.
  const both = runnerFor("run-1", keysOf(PQ.verifying, PAIR.verifying));
  assert.equal(provenFor(req(liveProofHeaders(serverFor("run-1", PAIR.signing), "viewer-1", NOW)), both, "viewer-1", NOW), true, "the Ed25519 proof, its key second");
  assert.equal(provenFor(req(liveProofHeaders(serverFor("run-1", PQ.signing), "viewer-1", NOW)), both, "viewer-1", NOW), true, "the ML-DSA-65 proof, its key first");
  assert.equal(provenFor(req(liveProofHeaders(serverFor("run-1", OTHER.signing), "viewer-1", NOW)), both, "viewer-1", NOW), false, "another Ed25519 key");
  assert.equal(provenFor(req(liveProofHeaders(serverFor("run-1", PQ_OTHER.signing), "viewer-1", NOW)), both, "viewer-1", NOW), false, "another ML-DSA-65 key");
  // Once only holds across the keys: a relayed proof taken under one key is not taken again.
  const relay = relayRunner(keysOf(PAIR.verifying, PQ.verifying));
  const proof = relayProofHeaders(relayServer(PQ.signing), to, NOW);
  assert.equal(relay(req(proof), to), true);
  assert.equal(relay(req(proof), to), false, "once only");
});

test("a signed proof's signature is 128 or 6618 lower-case hex digits, as its key's type makes it, and no other length or spelling", () => {
  const ed = liveProofHeaders(serverFor("run-1"), "viewer-1", NOW)[LIVE_SIGNATURE_HEADER];
  const pq = liveProofHeaders(serverFor("run-1", PQ.signing), "viewer-1", NOW)[LIVE_SIGNATURE_HEADER];
  const both = runnerFor("run-1", keysOf(PAIR.verifying, PQ.verifying));
  const taken = (said) => provenFor(req({ [LIVE_SIGNATURE_HEADER]: said }), both, "viewer-1", NOW);
  assert.equal(ed.split(".")[1].length, 128);
  assert.equal(pq.split(".")[1].length, 6618);
  assert.equal(taken(ed), true);
  assert.equal(taken(pq), true);
  for (const [said, why] of [[`${pq}00`, "one byte more"], [pq.slice(0, -2), "one byte less"], [`${pq}0`, "an odd digit more"], [`${ed}00`, "an Ed25519 signature one byte longer"], [ed.slice(0, -2), "one byte shorter"]]) {
    assert.equal(taken(said), false, why);
  }
  const [at, signature] = pq.split(".");
  assert.equal(taken(`${at}.${signature.toUpperCase()}`), false, "upper case: one spelling only");
  assert.equal(taken(`${at}.${signature.slice(0, 100).toUpperCase()}${signature.slice(100)}`), false, "partly upper case");
  assert.equal(taken(`${at}.${"0".repeat(6618)}`), false, "a signature of the right length that no key made");
});

test("AGENTRUN_RELAY_PUBLIC_KEY holds one public key or several, each Ed25519 or ML-DSA-65, given once, nothing else, and never more than MAX_RELAY_PUBLIC_KEYS; a refusal never prints a key", () => {
  const types = (verifying) => relayCheckOf({ [RELAY_PUBLIC_KEY_ENV]: verifying }, SEAL).publicKeys.map((key) => key.asymmetricKeyType);
  assert.deepEqual(types(PQ.verifying), ["ml-dsa-65"]);
  assert.deepEqual(types(keysOf(PAIR.verifying, PQ.verifying)), ["ed25519", "ml-dsa-65"]);
  assert.deepEqual(types(`\n\n  ${PAIR.verifying.trim()}\r\n\t${PQ.verifying.trim()}\n\n`), ["ed25519", "ml-dsa-65"], "any whitespace around and between them");
  assert.deepEqual(types(keysOf(...Array.from({ length: MAX_RELAY_PUBLIC_KEYS }, () => pairOf().verifying))).length, MAX_RELAY_PUBLIC_KEYS, "as many as MAX_RELAY_PUBLIC_KEYS");
  assert.equal(MAX_RELAY_PUBLIC_KEYS, 4);

  const body = (pem) => pem.split("\n").slice(1, 2).join("");
  const refused = (verifying, pattern, why) => assert.throws(() => relayCheckOf({ [RELAY_PUBLIC_KEY_ENV]: verifying }, SEAL), (error) => {
    assert.ok(error instanceof RelayKeyRefused, why);
    assert.match(error.message, pattern, why);
    assert.ok(!error.message.includes("-----"), `${why}: no PEM in the words`);
    for (const pem of [PAIR.verifying, PQ.verifying, PAIR.signing, PQ.signing]) assert.ok(!error.message.includes(body(pem)), `${why}: no key in the words`);
    return true;
  }, why);
  refused(keysOf(PAIR.verifying, PAIR.verifying), /AGENTRUN_RELAY_PUBLIC_KEY holds the same public key twice \(keys 1 and 2 of 2\)/, "the same key twice");
  refused(keysOf(PQ.verifying, PAIR.verifying, PQ.verifying.replace(/\n/g, "\r\n")), /the same public key twice \(keys 1 and 3 of 3\)/, "the same key twice, spelled with other line ends");
  refused(keysOf(PAIR.verifying, PQ.signing), /AGENTRUN_RELAY_PUBLIC_KEY is a private key/, "an ML-DSA-65 private key among them");
  refused(keysOf(PAIR.signing, PQ.verifying), /AGENTRUN_RELAY_PUBLIC_KEY is a private key/, "an Ed25519 private key among them");
  refused(PQ.signing, /AGENTRUN_RELAY_PUBLIC_KEY is a private key/, "an ML-DSA-65 private key alone");
  refused(keysOf(PAIR.verifying, "and the new one:", PQ.verifying), /holds text outside its PEM blocks/, "text between the keys");
  refused(keysOf("# relay keys", PAIR.verifying), /holds text outside its PEM blocks/, "text before them");
  refused(keysOf(PAIR.verifying, PQ.verifying.trim().slice(0, -5)), /holds text outside its PEM blocks/, "a key cut short");
  refused(keysOf(...Array.from({ length: MAX_RELAY_PUBLIC_KEYS + 1 }, () => pairOf().verifying)), /holds 5 public keys, more than the 4 it takes/, "too many keys");
  refused(keysOf(PAIR.verifying, "-----BEGIN PUBLIC KEY-----\nbm90IGEga2V5\n-----END PUBLIC KEY-----"), /AGENTRUN_RELAY_PUBLIC_KEY's key 2 of 2 is not a public key in PEM \(SPKI\)/, "a block that is no key");
  const rsaPkcs1 = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "pkcs1", format: "pem" });
  refused(rsaPkcs1, /AGENTRUN_RELAY_PUBLIC_KEY is not a public key in PEM \(SPKI\)/, "an RSA PUBLIC KEY block, no SPKI");
  for (const type of ["ml-dsa-44", "ml-dsa-87", "x25519", "ed448"]) {
    refused(keysOf(PAIR.verifying, pairOf(type).verifying), new RegExp(`AGENTRUN_RELAY_PUBLIC_KEY's key 2 of 2 is not an Ed25519 or ML-DSA-65 key \\(${type}\\)`), type);
  }
  const ec = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ type: "spki", format: "pem" });
  refused(ec, /AGENTRUN_RELAY_PUBLIC_KEY is not an Ed25519 or ML-DSA-65 key \(ec\)/, "an EC key");
});

test("the server signs with an Ed25519 or ML-DSA-65 private key alone: any other type is refused in words naming both, and no key", () => {
  assert.ok(liveReachOf({ [RELAY_SIGNING_KEY_ENV]: PQ.signing }, SEAL).signing, "ML-DSA-65");
  assert.equal(PQ.signing.length, 128, "Node writes an ML-DSA-65 private key as its seed alone");
  for (const type of ["ml-dsa-44", "ml-dsa-87", "x25519", "ed448"]) {
    assert.throws(() => liveReachOf({ [RELAY_SIGNING_KEY_ENV]: pairOf(type).signing }, SEAL), (error) => error instanceof RelayKeyRefused && new RegExp(`AGENTRUN_RELAY_SIGNING_KEY is not an Ed25519 or ML-DSA-65 key \\(${type}\\)`).test(error.message) && !error.message.includes("-----"), type);
  }
  const ec = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" });
  assert.throws(() => liveReachOf({ [RELAY_SIGNING_KEY_ENV]: ec }, SEAL), (error) => error instanceof RelayKeyRefused && /not an Ed25519 or ML-DSA-65 key \(ec\)/.test(error.message));
  assert.throws(() => liveReachOf({ [RELAY_SIGNING_KEY_ENV]: PQ.verifying }, SEAL), (error) => error instanceof RelayKeyRefused && /AGENTRUN_RELAY_SIGNING_KEY is not a private key/.test(error.message), "an ML-DSA-65 public key");
});

/** An ML-DSA-65 private key as OpenSSL writes it (`format`: its ml-dsa.output_formats; none, its default), or undefined
 *  where the `openssl` on PATH makes none (before OpenSSL 3.5, or LibreSSL). */
const opensslMlDsa = (format) => {
  try {
    return execFileSync("openssl", ["genpkey", "-algorithm", "ML-DSA-65", ...(format ? ["-provparam", `ml-dsa.output_formats=${format}`] : [])], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return undefined;
  }
};
const OPENSSL_SEED = opensslMlDsa("seed-only");

test("the server takes an ML-DSA-65 key from OpenSSL, the seed-only form (128 bytes of PEM) and the default one with its expanded key", { skip: OPENSSL_SEED === undefined && "no openssl with ML-DSA-65 on PATH (OpenSSL 3.5 or newer)" }, () => {
  assert.equal(OPENSSL_SEED.length, 128, "seed-only: 128 bytes of PEM");
  const both = opensslMlDsa();
  assert.ok(both.length > 5_000, `the default form: ${both.length} bytes of PEM`);
  for (const signing of [OPENSSL_SEED, both]) {
    const publicPem = createPublicKey(createPrivateKey(signing)).export({ type: "spki", format: "pem" });
    assert.equal(provenFor(req(liveProofHeaders(serverFor("run-1", signing), "viewer-1", NOW)), runnerFor("run-1", publicPem), "viewer-1", NOW), true);
  }
});

test("runner --check says how many public keys a runner holds and their types, and refuses each bad set in words that print no key", async () => {
  const check = async (verifying) => (await checkRunnerEnv({ env: { [RELAY_PUBLIC_KEY_ENV]: verifying }, read: () => undefined, answers: async () => true, dataDir: "/nonexistent-agentrun-check" })).filter((row) => row.name === RELAY_PUBLIC_KEY_ENV);
  const [one] = await check(PAIR.verifying);
  assert.equal(one.state, "ok");
  assert.match(one.why, /^1 public key \(Ed25519\): /);
  const [two] = await check(keysOf(PAIR.verifying, PQ.verifying));
  assert.equal(two.state, "ok");
  assert.match(two.why, /^2 public keys \(Ed25519, ML-DSA-65\): this runner takes the server's signed proofs under any of them alone/);
  for (const [verifying, pattern] of [
    [keysOf(PQ.verifying, PQ.verifying), /the same public key twice/],
    [keysOf(PAIR.verifying, PQ.signing), /is a private key/],
    [keysOf(PAIR.verifying, "x", PQ.verifying), /text outside its PEM blocks/],
    [keysOf(...Array.from({ length: MAX_RELAY_PUBLIC_KEYS + 1 }, () => pairOf().verifying)), /more than the 4 it takes/],
    [keysOf(PAIR.verifying, pairOf("ml-dsa-44").verifying), /key 2 of 2 is not an Ed25519 or ML-DSA-65 key \(ml-dsa-44\)/],
  ]) {
    const rows = await check(verifying);
    assert.deepEqual(rows.map((row) => row.state), ["bad"], JSON.stringify(rows));
    assert.match(rows[0].why, pattern);
    assert.ok(!JSON.stringify(rows).includes("-----"), "the check prints no key");
  }
});
