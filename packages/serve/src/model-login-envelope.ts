// The envelope a host that supplies a model login seals each login token in (modellogin/1, the launch hook's
// `model_login` kind: learning-judge.ts, runner/host-model-login.ts). The token is sealed to a key pair the run's own
// process (its worker, run-child.ts) makes for its claim, so the server, the store's relay and the runner carry
// ciphertext alone: none of them holds the private key, and only the worker opens it.
//
// Version 1, every primitive in both Node's `crypto` and Python's `cryptography` package:
//   - The worker's key: X25519. `worker_public_key` is its raw 32-byte public key in base64url (RFC 4648 section 5, no
//     padding: 43 characters).
//   - The host makes a new X25519 key pair for each answer (its public key `epk`, raw, base64url), and the shared
//     secret X25519(its private key, the worker's public key); an all-zero shared secret is refused.
//   - The key: HKDF-SHA256 (RFC 5869) over the shared secret, salt `epk || worker public key` (64 raw bytes), info
//     `agentrun model_login envelope v1` (UTF-8), 32 bytes.
//   - The seal: AES-256-GCM with that key, a random 12-byte `nonce`, the token's UTF-8 bytes as the plaintext, and the
//     binding (bindingText) as the additional data: `ciphertext` is the ciphertext with its 16-byte tag after it, in
//     base64url.
//   - The binding names the ask and the answer, each on a line of its own (`\n`, none after the last):
//       agentrun-model-login/1
//       event_id=<the ask's event_id>
//       run_id=<run_id>
//       epoch=<epoch, decimal>
//       turn=<turn, decimal>
//       provider=<provider>
//       connection_id=<connection_id>
//       generation=<generation, decimal>
//       worker_public_key=<worker_public_key, as asked>
//       expires_at=<expires_at, exactly as the answer writes it>
//     so an answer sealed for another ask, run, claim (its epoch), turn, connection, generation or key, or one whose
//     expiry was rewritten on its way, never opens.
// The answer on the wire: `{"envelope": {"v": 1, "epk": "...", "nonce": "...", "ciphertext": "..."}, "expires_at":
// "<RFC 3339, UTC>"}`. test/fixtures/model-login-envelope.json holds vectors a host's implementation is checked with.
import { createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, type KeyObject, randomBytes } from "node:crypto";

/** The envelope's version and its name, in the binding's first line. */
export const ENVELOPE_VERSION = 1;
export const BINDING_HEAD = "agentrun-model-login/1";
/** HKDF's info. */
export const ENVELOPE_INFO = "agentrun model_login envelope v1";
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
/** The most bytes of a token's ciphertext read: a login token is far shorter. */
const CIPHERTEXT_MAX = 8 * 1024;
/** The DER prefixes that wrap a raw X25519 key: SubjectPublicKeyInfo and PKCS #8 (RFC 8410). */
const SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");

/** What one envelope is bound to: the ask (its event id, run, claim epoch, turn, the run's connection and generation, the
 *  worker's key) and the answer's expiry, as its text says it. */
export interface EnvelopeBinding {
  readonly eventId: string;
  readonly runId: string;
  readonly epoch: number;
  readonly turn: number;
  readonly provider: string;
  readonly connectionId: string;
  readonly generation: number;
  readonly workerPublicKey: string;
  readonly expiresAt: string;
}

/** The envelope as the host's answer and the relay carry it. */
export interface ModelLoginEnvelope {
  readonly v: 1;
  readonly epk: string;
  readonly nonce: string;
  readonly ciphertext: string;
}

const B64URL = /^[A-Za-z0-9_-]+$/;
/** `text` as base64url bytes, exactly `bytes` of them when given; undefined for anything else. */
function b64url(text: unknown, bytes?: number): Buffer | undefined {
  if (typeof text !== "string" || !B64URL.test(text)) return undefined;
  const out = Buffer.from(text, "base64url");
  // A round trip that differs is a text with stray bits or padding, read as another value: refused.
  if (out.toString("base64url") !== text) return undefined;
  return bytes === undefined || out.length === bytes ? out : undefined;
}

/** A value on one binding line: no line break, so no line reads as another. */
const LINE_SAFE = /^[^\n\r]*$/;

/** The binding's text, the additional data the envelope is sealed with; throws for a value that would break its lines. */
export function bindingText(binding: EnvelopeBinding): string {
  const lines = [
    ["event_id", binding.eventId], ["run_id", binding.runId], ["epoch", decimal(binding.epoch)], ["turn", decimal(binding.turn)],
    ["provider", binding.provider], ["connection_id", binding.connectionId], ["generation", decimal(binding.generation)],
    ["worker_public_key", binding.workerPublicKey], ["expires_at", binding.expiresAt],
  ] as const;
  for (const [name, value] of lines) if (!value || !LINE_SAFE.test(value)) throw new Error(`a model login's binding has no ${name} it can write`);
  return [BINDING_HEAD, ...lines.map(([name, value]) => `${name}=${value}`)].join("\n");
}

function decimal(value: number): string {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("a model login's binding takes whole numbers from 0");
  return String(value);
}

/** The envelope `value` names (a host's answer's, a relay row's), or undefined where it is not one in shape. */
export function envelopeOf(value: unknown): ModelLoginEnvelope | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const { v, epk, nonce, ciphertext, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length || v !== ENVELOPE_VERSION) return undefined;
  if (!b64url(epk, KEY_BYTES) || !b64url(nonce, NONCE_BYTES)) return undefined;
  const sealed = b64url(ciphertext);
  if (!sealed || sealed.length <= TAG_BYTES || sealed.length > CIPHERTEXT_MAX) return undefined;
  return { v: 1, epk: epk as string, nonce: nonce as string, ciphertext: ciphertext as string };
}

/** Whether `text` is a worker's public key as an ask carries it: 32 raw bytes in base64url. */
export const publicKeyShaped = (text: unknown): text is string => b64url(text, KEY_BYTES) !== undefined;

const rawPublic = (key: KeyObject): Buffer => (key.export({ format: "der", type: "spki" }) as Buffer).subarray(SPKI_PREFIX.length);
const publicFromRaw = (raw: Buffer): KeyObject => createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: "der", type: "spki" });

/** The envelope's key: HKDF-SHA256 over X25519's shared secret, salted with both public keys. */
function envelopeKey(own: KeyObject, other: Buffer, epk: Buffer, worker: Buffer): Buffer {
  const shared = diffieHellman({ privateKey: own, publicKey: publicFromRaw(other) });
  if (shared.every((byte) => byte === 0)) throw new Error("a model login's envelope has no shared secret");
  return Buffer.from(hkdfSync("sha256", shared, Buffer.concat([epk, worker]), Buffer.from(ENVELOPE_INFO, "utf8"), KEY_BYTES));
}

/** `token` sealed to `binding.workerPublicKey` (a host's side: AgentRun seals none in production; its tests and the
 *  vectors do). `fixed`: the host's private key (raw, 32 bytes) and nonce, for a vector alone. */
export function sealModelLogin(token: string, binding: EnvelopeBinding, fixed?: { readonly ephemeralPrivate: Buffer; readonly nonce: Buffer }): ModelLoginEnvelope {
  const worker = b64url(binding.workerPublicKey, KEY_BYTES);
  if (!worker) throw new Error("a model login is sealed to a worker's X25519 public key, 32 bytes in base64url");
  const own = fixed ? createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, fixed.ephemeralPrivate]), format: "der", type: "pkcs8" }) : generateKeyPairSync("x25519").privateKey;
  const epk = rawPublic(createPublicKey(own));
  const nonce = fixed?.nonce ?? randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", envelopeKey(own, worker, epk, worker), nonce).setAAD(Buffer.from(bindingText(binding), "utf8"));
  const sealed = Buffer.concat([cipher.update(Buffer.from(token, "utf8")), cipher.final(), cipher.getAuthTag()]);
  return { v: 1, epk: epk.toString("base64url"), nonce: nonce.toString("base64url"), ciphertext: sealed.toString("base64url") };
}

/** A worker's key pair for one claim: its public key as an ask carries it, and the one way to use its private key, which
 *  never leaves this object (no export, no field). */
export interface WorkerKeys {
  readonly publicKey: string;
  /** The token `envelope` holds, opened under `binding` (whose `workerPublicKey` must be this pair's); throws, in words
   *  that hold nothing of it, where it does not open. */
  open(envelope: ModelLoginEnvelope, binding: EnvelopeBinding): string;
}

/** A new key pair (X25519), made in the process that opens with it. `privateRaw`: a vector's fixed key, for tests. */
export function newWorkerKeys(privateRaw?: Buffer): WorkerKeys {
  const privateKey = privateRaw ? createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, privateRaw]), format: "der", type: "pkcs8" }) : generateKeyPairSync("x25519").privateKey;
  const own = rawPublic(createPublicKey(privateKey));
  const publicKey = own.toString("base64url");
  return {
    publicKey,
    open(envelope, binding) {
      if (binding.workerPublicKey !== publicKey) throw new Error("the model login's answer is bound to another key");
      const epk = b64url(envelope.epk, KEY_BYTES);
      const nonce = b64url(envelope.nonce, NONCE_BYTES);
      const sealed = b64url(envelope.ciphertext);
      if (envelope.v !== ENVELOPE_VERSION || !epk || !nonce || !sealed || sealed.length <= TAG_BYTES) throw new Error("the model login's envelope is not in its shape");
      try {
        const decipher = createDecipheriv("aes-256-gcm", envelopeKey(privateKey, epk, epk, own), nonce).setAAD(Buffer.from(bindingText(binding), "utf8"));
        decipher.setAuthTag(sealed.subarray(sealed.length - TAG_BYTES));
        const plain = Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - TAG_BYTES)), decipher.final()]);
        const token = new TextDecoder("utf-8", { fatal: true }).decode(plain);
        plain.fill(0);
        return token;
      } catch {
        throw new Error("the model login's envelope does not open for this run's ask");
      }
    },
  };
}

/** A token's fingerprint, the one thing of a refused token an ask carries again: `sha256:` and the hex SHA-256 of its
 *  UTF-8 bytes. */
export const tokenFingerprint = (token: string): string => `sha256:${createHash("sha256").update(token, "utf8").digest("hex")}`;

/** Whether `text` is a fingerprint in tokenFingerprint's shape. */
export const fingerprintShaped = (text: unknown): text is string => typeof text === "string" && /^sha256:[0-9a-f]{64}$/.test(text);
