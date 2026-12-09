// A live viewer on a runner on another host than its server (one image, a server and its runners apart). The runner says
// where it answers (AGENTRUN_RUNNER_LIVE_HOST: a host name or IPv4 address the server reaches it at; the viewers listen
// on AGENTRUN_RUNNER_LIVE_BIND, that host by default) and puts that host in each viewer's row. The server dials a row's
// host only when it is one of its runners' (AGENTRUN_RUNNER_HOSTS, a comma list), else the row reads as no viewer: a
// store writer that is no runner can't aim the server's socket elsewhere. Each request the server makes of a runner's
// viewer (the HEAD that asks whether it answers, and the proxied WebSocket) carries the proxy's proof of the viewer's
// id, its run and the time. A runner's endpoint off loopback takes no request without a good, fresh proof for its own
// viewer. The proof is not the viewer's: the hello's token still decides who watches. The hop is plain HTTP, for a
// private network (the server and its runners' own); TLS on it is a later step.
//
// The proof comes in two kinds. The signed one (LIVE_SIGNATURE_HEADER) is a signature by the server's own key
// (AGENTRUN_RELAY_SIGNING_KEY, Ed25519 or ML-DSA-65), which a runner checks with public keys alone
// (AGENTRUN_RELAY_PUBLIC_KEY): a runner can make no proof another runner takes. A runner holds one public key or several
// (MAX_RELAY_PUBLIC_KEYS at most, each Ed25519 or ML-DSA-65, their SPKI PEMs one after another) and takes a proof that
// verifies under any of them, which is what lets the server's key change with no request refused: runners first hold
// the old and the new public keys, then the server signs with the new key, then runners hold the new key alone. The
// signature's length says its key's type (64 bytes Ed25519, 3309 ML-DSA-65), and a proof is checked under the keys of
// that type alone. An ML-DSA-65 proof's header is about 6.6 KB, within the 16 KB of headers Node takes by default. The
// other proof (LIVE_PROOF_HEADER) is an HMAC under the viewer's run's key (reachForRun, liveForRun), derived from a key
// derived from the seal key the server and its runners share. A runner with a public key takes the signed proof alone;
// one without it keeps the HMAC. A server with the signing key sends both, so old and new runners take its requests
// side by side while a deploy rolls out.
//
// Runners that are replicas of one deployment (Kubernetes pods, a platform's instances) have no host name of their own
// the server resolves, and their addresses change at each start. For them both settings take an IPv4 block in CIDR form:
// a runner whose AGENTRUN_RUNNER_LIVE_HOST is a block answers at its own address in that block (its one network
// interface address there), and a server whose AGENTRUN_RUNNER_HOSTS lists a block dials any IPv4 address in it. The
// block is the private network the runners' addresses come from (a cluster's pod range), and the proof above still
// guards every request on it.
import { createHmac, createPrivateKey, createPublicKey, hkdfSync, type KeyObject, sign, timingSafeEqual, verify } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { networkInterfaces } from "node:os";

/** The header the proxy's HMAC proof travels in. */
export const LIVE_PROOF_HEADER = "x-agentrun-live";
/** The header the proxy's signed proof travels in: `<ms>.<signature, lower-case hex>`. */
export const LIVE_SIGNATURE_HEADER = "x-agentrun-live-sig";
/** The server's Ed25519 or ML-DSA-65 private key (PKCS#8 PEM) that signs its proofs: a secret, the server's alone. */
export const RELAY_SIGNING_KEY_ENV = "AGENTRUN_RELAY_SIGNING_KEY";
/** The server's public keys (SPKI PEM, one or more, one after another) a runner checks the signed proofs with: no
 *  secret. */
export const RELAY_PUBLIC_KEY_ENV = "AGENTRUN_RELAY_PUBLIC_KEY";
/** The most public keys AGENTRUN_RELAY_PUBLIC_KEY holds: a change of the server's key needs two. */
export const MAX_RELAY_PUBLIC_KEYS = 4;
/** How far a proof's time may be from the endpoint's clock. */
export const LIVE_PROOF_MS = 60_000;
/** A host a row may name: a DNS name or an IPv4 address, nothing with a port, a path or a scheme. */
const HOST = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
/** Where every viewer answers when its runner is on the server's own machine. */
export const LOOPBACK = "127.0.0.1"; // key-gate: loopback-rule where a viewer on the same machine as its server answers
/** The derived key's label: the seal key itself is never a MAC key. */
const LABEL = "agentrun live proxy v1";

export const isLiveHost = (host: unknown): host is string => typeof host === "string" && HOST.test(host);

const proofKey = (sealKey: Buffer): Buffer => Buffer.from(hkdfSync("sha256", sealKey, Buffer.alloc(0), LABEL, 32));
const mac = (key: Buffer, viewerId: string, at: number): string => createHmac("sha256", key).update(`${viewerId}\n${at}`).digest("hex");

/** What a signed proof names: a live viewer of a run (null: of no run), or a relayed dial. */
type Signed = readonly ["live", string | null, string] | readonly ["relay", string, string, string];
/** The bytes a signed proof signs: its label, what it names and its time, as a JSON array, which has one spelling for
 *  each and keeps every field apart whatever it holds. */
const SIGNED_LABEL = "agentrun proof v1";
const signedBytes = (signed: Signed, at: number): Buffer => Buffer.from(JSON.stringify([SIGNED_LABEL, ...signed, at]));
const signedProof = (signing: KeyObject, signed: Signed, at: number): string => `${at}.${sign(null, signedBytes(signed, at), signing).toString("hex")}`;

/** The key types a relay key may have (Node's asymmetricKeyType), each with its name in words and its signature's length
 *  in bytes: no two share a length, so a signature's length says which keys may have made it. */
const RELAY_KEY_TYPES = { "ed25519": { words: "Ed25519", signatureBytes: 64 }, "ml-dsa-65": { words: "ML-DSA-65", signatureBytes: 3309 } } as const;
type RelayKeyType = keyof typeof RELAY_KEY_TYPES;
const isRelayKeyType = (type: string | undefined): type is RelayKeyType => type !== undefined && Object.hasOwn(RELAY_KEY_TYPES, type);
/** The key type whose signatures are `bytes` long, if any. */
const typeOfSignature = (bytes: number): RelayKeyType | undefined => (Object.keys(RELAY_KEY_TYPES) as RelayKeyType[]).find((type) => RELAY_KEY_TYPES[type].signatureBytes === bytes);
/** A signed proof as sent: its time, then a signature of a supported length (128 hex digits Ed25519, 6618 ML-DSA-65). */
const SIGNED_FORM = /^(\d{1,16})\.([0-9a-f]{128}|[0-9a-f]{6618})$/;
/** An HMAC proof as sent: its time, then the SHA-256 MAC. */
const HMAC_FORM = /^(\d{1,16})\.([0-9a-f]{64})$/;

/** A relay key's type in words (`Ed25519`, `ML-DSA-65`), for a check's row: never the key. */
export const relayKeyWords = (key: KeyObject): string => (isRelayKeyType(key.asymmetricKeyType) ? RELAY_KEY_TYPES[key.asymmetricKeyType].words : key.asymmetricKeyType ?? key.type);

/** A relay key the server or a runner cannot take: not a key, neither Ed25519 nor ML-DSA-65, (as a runner's public keys)
 *  a private one, one held twice, text beside them or too many. Its words name the variable and never the key. */
export class RelayKeyRefused extends Error {
  override readonly name = "RelayKeyRefused";
}

const unsupported = (where: string, key: KeyObject): RelayKeyRefused | undefined =>
  isRelayKeyType(key.asymmetricKeyType) ? undefined : new RelayKeyRefused(`${where} is not an Ed25519 or ML-DSA-65 key (${key.asymmetricKeyType ?? key.type}): make one with \`openssl genpkey -algorithm ed25519\` or \`openssl genpkey -algorithm ML-DSA-65 -provparam ml-dsa.output_formats=seed-only\``);

/** The server's signing key, from AGENTRUN_RELAY_SIGNING_KEY; undefined unset (it then sends the HMAC proof alone). */
function signingKeyOf(pem: string | undefined): KeyObject | undefined {
  if (!pem?.trim()) return undefined;
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch {
    throw new RelayKeyRefused(`${RELAY_SIGNING_KEY_ENV} is not a private key in PEM (PKCS#8): the server signs its runners' proofs with it`);
  }
  const refused = unsupported(RELAY_SIGNING_KEY_ENV, key);
  if (refused) throw refused;
  return key;
}

/** One PEM block, whatever its label: the label is group 1. */
const PEM_BLOCK = /-----BEGIN ([A-Z0-9 ]{1,64})-----[\s\S]*?-----END \1-----/g;

const parsesAsPrivate = (pem: string): boolean => {
  try {
    createPrivateKey(pem);
    return true;
  } catch {
    return false;
  }
};

/** An SPKI PEM block's public key, or undefined where it is none. */
const spkiOf = (block: { readonly pem: string; readonly label: string }): KeyObject | undefined => {
  if (block.label !== "PUBLIC KEY") return undefined;
  try {
    return createPublicKey(block.pem);
  } catch {
    return undefined;
  }
};

/** A runner's public keys, from AGENTRUN_RELAY_PUBLIC_KEY (SPKI PEMs, one after another, whitespace between them);
 *  undefined unset. A private key among them is refused, not reduced to its public half: a runner holds no signing
 *  material. So are text outside the PEM blocks, a block that is no public key, a key neither Ed25519 nor ML-DSA-65, a
 *  key held twice, and more than MAX_RELAY_PUBLIC_KEYS keys. */
function publicKeysOf(value: string | undefined): readonly KeyObject[] | undefined {
  if (!value?.trim()) return undefined;
  const blocks = [...value.matchAll(PEM_BLOCK)].map((match) => ({ pem: match[0], label: match[1]! }));
  if (blocks.some((block) => block.label.includes("PRIVATE KEY")) || parsesAsPrivate(value)) {
    throw new RelayKeyRefused(`${RELAY_PUBLIC_KEY_ENV} is a private key: a runner holds the server's public keys alone (SPKI PEM, \`openssl pkey -pubout\`), and the private one stays on the server`);
  }
  if (blocks.length === 0) throw new RelayKeyRefused(`${RELAY_PUBLIC_KEY_ENV} is not a public key in PEM (SPKI): the runner checks the server's proofs with it`);
  if (value.replace(PEM_BLOCK, "").trim() !== "") {
    throw new RelayKeyRefused(`${RELAY_PUBLIC_KEY_ENV} holds text outside its PEM blocks: give the server's public keys alone (SPKI PEM), one after another`);
  }
  if (blocks.length > MAX_RELAY_PUBLIC_KEYS) {
    throw new RelayKeyRefused(`${RELAY_PUBLIC_KEY_ENV} holds ${blocks.length} public keys, more than the ${MAX_RELAY_PUBLIC_KEYS} it takes: a change of the server's key needs two, the old and the new`);
  }
  const keys: KeyObject[] = [];
  const seen = new Map<string, number>();
  for (const [i, block] of blocks.entries()) {
    const where = blocks.length === 1 ? RELAY_PUBLIC_KEY_ENV : `${RELAY_PUBLIC_KEY_ENV}'s key ${i + 1} of ${blocks.length}`;
    const key = spkiOf(block);
    if (!key) throw new RelayKeyRefused(`${where} is not a public key in PEM (SPKI): the runner checks the server's proofs with it`);
    const refused = unsupported(where, key);
    if (refused) throw refused;
    const der = key.export({ type: "spki", format: "der" }).toString("base64");
    const before = seen.get(der);
    if (before !== undefined) throw new RelayKeyRefused(`${RELAY_PUBLIC_KEY_ENV} holds the same public key twice (keys ${before + 1} and ${i + 1} of ${blocks.length}): give each key once`);
    seen.set(der, i);
    keys.push(key);
  }
  return keys;
}

/** How a runner checks the server's proofs: by the HMAC under a key derived from the seal key (a runner without a public
 *  key), or by the server's public keys (a proof is good under any of them), under which it takes no HMAC proof. */
export type ProofCheck = { readonly key: Buffer; readonly publicKeys?: undefined } | { readonly publicKeys: readonly KeyObject[]; readonly key?: undefined };

/** A runner's check of the server's proofs, from its environment (AGENTRUN_RELAY_PUBLIC_KEY) and the seal key: the
 *  public keys where they are set, and the seal key is then not read; else the HMAC key derived from the seal key. Bad
 *  public keys are refused (RelayKeyRefused), never passed over for the HMAC. */
export function relayCheckOf(env: { readonly AGENTRUN_RELAY_PUBLIC_KEY?: string | undefined }, sealKey: Buffer): ProofCheck {
  const publicKeys = publicKeysOf(env[RELAY_PUBLIC_KEY_ENV]);
  return publicKeys ? { publicKeys } : { key: proofKey(sealKey) };
}

/** An IPv4 block, `a.b.c.d/n`: its network address as a 32-bit number and its prefix length. */
export type Ipv4Block = { readonly base: number; readonly bits: number };
/** The shortest prefix a block may have: a /8 is a whole private range, and anything wider is no runners' network. */
export const MIN_BLOCK_BITS = 8;
const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

/** `address` (dotted IPv4, no leading zeros) as a 32-bit number, or undefined. */
export function ipv4Of(address: string): number | undefined {
  const match = IPV4.exec(address);
  return match ? match.slice(1).reduce((sum, octet) => sum * 256 + Number(octet), 0) : undefined;
}

const maskOf = (bits: number): number => (bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0);

/** `value` as an IPv4 block: its address the block's network address (no host bits set) and its prefix from
 *  MIN_BLOCK_BITS to 32; else undefined. */
export function ipv4BlockOf(value: string): Ipv4Block | undefined {
  const match = /^([0-9.]+)\/(\d{1,2})$/.exec(value);
  if (!match) return undefined;
  const base = ipv4Of(match[1]!);
  const bits = Number(match[2]);
  if (base === undefined || bits < MIN_BLOCK_BITS || bits > 32 || ((base & ~maskOf(bits)) >>> 0) !== 0) return undefined;
  return { base, bits };
}

/** Whether IPv4 `address` is in `block`. */
export const inBlock = (address: number, block: Ipv4Block): boolean => ((address & maskOf(block.bits)) >>> 0) === block.base;

/** What the server needs to reach a runner's viewer: the hosts it dials (its runners'), the IPv4 blocks whose every
 *  address it dials (its runners' network), the HMAC proof's key, the signing key where it has one, and the run whose
 *  viewers the reach is for (reachForRun). `refused`: told each host a row names that it dials not (the server's log),
 *  so a refusal is said, never only a viewer that does not answer. */
export type LiveReach = {
  readonly hosts: ReadonlySet<string>;
  readonly blocks: readonly Ipv4Block[];
  readonly key: Buffer;
  readonly signing?: KeyObject;
  readonly run?: string;
  readonly refused?: (host: string) => void;
};

/** The server's reach, from its environment (AGENTRUN_RUNNER_HOSTS: host names, IPv4 addresses and IPv4 blocks;
 *  AGENTRUN_RELAY_SIGNING_KEY, the key it signs its proofs with) and the seal key. A host entry that is none of them is
 *  left out; a signing key that is no Ed25519 or ML-DSA-65 private key is refused (RelayKeyRefused). */
export function liveReachOf(env: { readonly AGENTRUN_RUNNER_HOSTS?: string | undefined; readonly AGENTRUN_RELAY_SIGNING_KEY?: string | undefined }, sealKey: Buffer): LiveReach {
  const entries = (env.AGENTRUN_RUNNER_HOSTS ?? "").split(",").map((host) => host.trim().toLowerCase());
  const hosts = new Set(entries.filter(isLiveHost));
  const blocks = entries.map(ipv4BlockOf).filter((block): block is Ipv4Block => block !== undefined);
  const signing = signingKeyOf(env[RELAY_SIGNING_KEY_ENV]);
  return { hosts, blocks, key: proofKey(sealKey), ...(signing ? { signing } : {}) };
}

/** Where the server dials `host` (a row's): loopback with none; the host when it is one of its runners' or an IPv4
 *  address in one of their blocks; else nowhere, and `reach.refused` is told. With no AGENTRUN_RUNNER_HOSTS that is
 *  loopback alone. */
export function dialHost(host: string | undefined, reach: LiveReach | undefined): string | undefined {
  if (host === undefined || host === LOOPBACK) return LOOPBACK;
  if (reach === undefined) return undefined;
  if (reach.hosts.has(host.toLowerCase())) return host;
  const address = ipv4Of(host);
  if (address !== undefined && reach.blocks.some((block) => inBlock(address, block))) return host;
  reach.refused?.(host);
  return undefined;
}

/** The server's words for a host it does not dial (LiveReach.refused). */
export const refusedHostWords = (host: string): string => `a runner's row names the host ${host}, which is not loopback and not one of AGENTRUN_RUNNER_HOSTS: nothing is dialled there; list the runners' hosts (or their IPv4 block) in AGENTRUN_RUNNER_HOSTS on the server`;

/** The proxy's HMAC proof for viewer `viewerId`, at `at` (ms). */
export const liveProof = (reach: Pick<LiveReach, "key">, viewerId: string, at: number = Date.now()): string => `${at}.${mac(reach.key, viewerId, at)}`;

/** The headers that carry the proxy's proofs for viewer `viewerId` of the reach's run, at `at` (ms): the HMAC's always,
 *  and the signed one's where the server has a signing key. */
export function liveProofHeaders(reach: Pick<LiveReach, "key" | "signing" | "run">, viewerId: string, at: number = Date.now()): Record<string, string> {
  return {
    [LIVE_PROOF_HEADER]: liveProof(reach, viewerId, at),
    ...(reach.signing ? { [LIVE_SIGNATURE_HEADER]: signedProof(reach.signing, ["live", reach.run ?? null, viewerId], at) } : {}),
  };
}

/** Where a runner's viewers answer: the host the server reaches it at (put in each row), the address they listen on,
 *  how it checks the server's proofs, and the run whose viewers they are (liveForRun). */
export type RunnerLive = { readonly host: string; readonly bind: string; readonly run?: string } & ProofCheck;

/** This machine's network interfaces, as node:os reads them: an injection point for tests. */
export type Interfaces = () => ReturnType<typeof networkInterfaces>;

/** A runner's live host it cannot take: its AGENTRUN_RUNNER_LIVE_HOST names a block that holds none, or more than one,
 *  of this machine's addresses. Thrown at the runner's start, so it never says it answers where the server cannot
 *  reach it. */
export class RunnerLiveRefused extends Error {
  override readonly name = "RunnerLiveRefused";
}

/** This machine's one IPv4 address in `block` (AGENTRUN_RUNNER_LIVE_HOST as a block, named `given`); refused in words
 *  with none or several. */
function ownAddressIn(block: Ipv4Block, given: string, interfaces: Interfaces): string {
  const found = new Set<string>();
  for (const addresses of Object.values(interfaces())) {
    for (const one of addresses ?? []) {
      const address = one.family === "IPv4" && !one.internal ? ipv4Of(one.address) : undefined;
      if (address !== undefined && inBlock(address, block)) found.add(one.address);
    }
  }
  if (found.size === 1) return [...found][0]!;
  throw new RunnerLiveRefused(found.size === 0
    ? `AGENTRUN_RUNNER_LIVE_HOST is ${given}, and no network interface of this machine has an IPv4 address in it: name the block this runner's address is in, or the host the server reaches it at`
    : `AGENTRUN_RUNNER_LIVE_HOST is ${given}, and this machine has ${found.size} IPv4 addresses in it (${[...found].sort().join(", ")}): name a narrower block, or the host the server reaches it at`);
}

/** The runner's live host, from its environment (AGENTRUN_RUNNER_LIVE_HOST, AGENTRUN_RUNNER_LIVE_BIND,
 *  AGENTRUN_RELAY_PUBLIC_KEY) and the seal key (relayCheckOf: not read where the public key is set); undefined with none
 *  (or one that is not a host): its viewers answer on loopback, as on a server's own machine. An IPv4 block for a host is
 *  this machine's own address in it (refused, RunnerLiveRefused, with none or several). */
export function runnerLiveOf(env: { readonly AGENTRUN_RUNNER_LIVE_HOST?: string | undefined; readonly AGENTRUN_RUNNER_LIVE_BIND?: string | undefined; readonly AGENTRUN_RELAY_PUBLIC_KEY?: string | undefined }, sealKey: Buffer, interfaces: Interfaces = networkInterfaces): RunnerLive | undefined {
  // Lower case, as a URL's hostname reads a DNS name and the server's runners' hosts are read (liveReachOf): one form for
  // the links, the origins and the rows.
  const given = env.AGENTRUN_RUNNER_LIVE_HOST?.trim().toLowerCase();
  const block = given === undefined ? undefined : ipv4BlockOf(given);
  const host = block !== undefined ? ownAddressIn(block, given!, interfaces) : given;
  if (!isLiveHost(host) || host === LOOPBACK) return undefined;
  const bind = env.AGENTRUN_RUNNER_LIVE_BIND?.trim().toLowerCase();
  return { host, bind: bind && (isLiveHost(bind) || bind === "0.0.0.0") ? bind : host, ...relayCheckOf(env, sealKey) };
}

/** A run's own HMAC proof key, from the runners' shared one: what proves a request for one run's viewers and no other's.
 *  A run's own process is handed its run's (held.ts liveAt), never the shared key, so it can open no other run's viewer. */
const runKey = (key: Buffer, runId: string): Buffer => createHmac("sha256", key).update(`${RUN_LABEL}\n${runId}`).digest();
/** The run label of runKey: another MAC than the proof's own. */
const RUN_LABEL = "agentrun live run v1";

/** Run `runId`'s own HMAC live-view key, derived from the seal key: the server's to derive, and to hand a runner that
 *  checks HMAC proofs for that run, so a runner need not hold the seal key for it. */
export const liveRunKeyOf = (sealKey: Buffer, runId: string): Buffer => runKey(proofKey(sealKey), runId);

/** The server's reach for run `runId`'s viewers: its hosts and blocks, under that run's key, its proofs signed for that
 *  run. */
export const reachForRun = (reach: LiveReach, runId: string): LiveReach => ({ hosts: reach.hosts, blocks: reach.blocks, key: runKey(reach.key, runId), ...(reach.signing ? { signing: reach.signing } : {}), run: runId, ...(reach.refused ? { refused: reach.refused } : {}) });

/** A runner's live address for run `runId`'s viewers: its host and bind, under that run's key (the HMAC's), or the
 *  server's public keys with that run's proofs alone. */
export const liveForRun = (live: RunnerLive, runId: string): RunnerLive => ({ host: live.host, bind: live.bind, run: runId, ...(live.publicKeys ? { publicKeys: live.publicKeys } : { key: runKey(live.key, runId) }) });

/** The proof `check` takes from `req` for `signed` (and, for an HMAC, its `subject`), good and fresh (its time within
 *  `windowMs` of `now`): the MAC or signature as sent, the one spelling it has; else undefined. A signature is checked
 *  under the public keys of the type its length says alone, and is good under any one of them. */
function provedBy(req: Pick<IncomingMessage, "headers">, check: ProofCheck, proof: { readonly subject: string; readonly signed: Signed }, now: number, windowMs: number): string | undefined {
  const said = req.headers[check.publicKeys ? LIVE_SIGNATURE_HEADER : LIVE_PROOF_HEADER];
  const match = typeof said === "string" ? (check.publicKeys ? SIGNED_FORM : HMAC_FORM).exec(said) : null;
  if (!match) return undefined;
  const at = Number(match[1]);
  if (!Number.isSafeInteger(at) || Math.abs(now - at) > windowMs) return undefined;
  const got = Buffer.from(match[2]!, "hex");
  if (check.publicKeys) {
    const type = typeOfSignature(got.length);
    const bytes = signedBytes(proof.signed, at);
    return check.publicKeys.some((key) => key.asymmetricKeyType === type && verify(null, bytes, key, got)) ? match[2] : undefined;
  }
  const want = Buffer.from(mac(check.key, proof.subject, at), "hex");
  return got.length === want.length && timingSafeEqual(got, want) ? match[2] : undefined;
}

/** Whether `req` carries a good, fresh proof for viewer `viewerId` of `live`'s run under its check: its time within
 *  `windowMs` of the endpoint's clock (LIVE_PROOF_MS by default). */
export function provenFor(req: Pick<IncomingMessage, "headers">, live: ProofCheck & { readonly run?: string }, viewerId: string, now: number = Date.now(), windowMs: number = LIVE_PROOF_MS): boolean {
  return provedBy(req, live, { subject: viewerId, signed: ["live", live.run ?? null, viewerId] }, now, windowMs) !== undefined;
}

// A dial relayed to its runner (dial-relay.ts): a machine a runner in a process of its own made dials the server's
// attach route, and the server proxies its socket to that runner's attach listener with the same proofs, under the same
// keys (the runners' shared HMAC key, not a run's), over a subject of its own. The subject binds the machine's token (its SHA-256), the runner the token's row names
// and that runner's incarnation (its process since its start), so a proof opens that one token's socket on that one
// runner and nowhere else. Its window is RELAY_PROOF_MS, and the runner takes each proof once (relayProofs).

/** How far a relay's proof's time may be from the runner's clock: the one hop's time, and no more. */
export const RELAY_PROOF_MS = 10_000;

/** The header the server's relay hop names a paired computer's token in, by its SHA-256 (lower-case hex) alone: the
 *  runner's listener needs no more (the proof binds that hash, and the box's row is found by it), and a paired token
 *  never expires, so it never leaves the server. A minted machine's token, of one run and ending with it, goes as its
 *  bearer. */
export const RELAY_TOKEN_HEADER = "x-agentrun-relay-token";

/** A SHA-256 as RELAY_TOKEN_HEADER carries it. */
export const isTokenSha256 = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

/** How long the server waits for a runner's attach listener to take a relayed dial. */
export const RELAY_CONNECT_MS = 10_000;

/** What a relay's proof binds: the machine's token (its SHA-256), the runner its row names, and that runner's
 *  incarnation. A viewer's id has no newline, so no relay subject is ever a viewer's. */
export type RelayTo = { readonly tokenSha256: string; readonly runner: string; readonly incarnation: string };
const relaySubject = (to: RelayTo): string => `attach relay\n${to.tokenSha256}\n${to.runner}\n${to.incarnation}`;

const relaySigned = (to: RelayTo): Signed => ["relay", to.tokenSha256, to.runner, to.incarnation];

/** The server's HMAC proof for relaying the dial of token `to.tokenSha256` to runner `to.runner`, at `at` (ms). */
export const relayProof = (reach: Pick<LiveReach, "key">, to: RelayTo, at: number = Date.now()): string => liveProof(reach, relaySubject(to), at);

/** The headers that carry the server's proofs for relaying the dial `to`, at `at` (ms): the HMAC's always, and the
 *  signed one's where the server has a signing key. */
export function relayProofHeaders(reach: Pick<LiveReach, "key" | "signing">, to: RelayTo, at: number = Date.now()): Record<string, string> {
  return {
    [LIVE_PROOF_HEADER]: relayProof(reach, to, at),
    ...(reach.signing ? { [LIVE_SIGNATURE_HEADER]: signedProof(reach.signing, relaySigned(to), at) } : {}),
  };
}

/** The HMAC proof's key, from the seal key, for a runner's attach listener (whatever host it answers on). */
export const relayKeyOf = (sealKey: Buffer): Pick<LiveReach, "key"> => ({ key: proofKey(sealKey) });

/** A runner's check of the relay's proofs: good, fresh (RELAY_PROOF_MS) and for `to`, and never one it took before, so
 *  a proof read off the hop opens no second socket. A proof is taken once by its MAC or signature, not by the header as
 *  sent: the time reads as a number, so `0<ms>.<mac>` is the same proof as `<ms>.<mac>`, while the MAC or signature
 *  (lower-case hex only) has one spelling for each subject and time. */
export function relayProofs(check: ProofCheck, now: () => number = Date.now): (req: Pick<IncomingMessage, "headers">, to: RelayTo) => boolean {
  const taken = new Map<string, number>();
  return (req, to) => {
    const at = now();
    for (const [proof, until] of taken) if (until < at) taken.delete(proof);
    const proved = provedBy(req, check, { subject: relaySubject(to), signed: relaySigned(to) }, at, RELAY_PROOF_MS);
    if (proved === undefined || taken.has(proved)) return false;
    taken.set(proved, at + 2 * RELAY_PROOF_MS);
    return true;
  };
}
