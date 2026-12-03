// Who may call the runner API: a request from a source among the server's runners' hosts (AGENTRUN_RUNNER_HOSTS), with a
// runner key whose SHA-256 the server holds (AGENTRUN_RUNNER_KEY_HASHES), and, for anything of one run, the claim token
// the server minted with that run's claim (runs.claim_token_hash). The server never holds a runner key itself, and a
// claim token only as its hash in the store.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { inBlock, type Ipv4Block, ipv4BlockOf, ipv4Of, isLiveHost } from "../live-reach.js";

/** A setting of the runner API's that the server can't start with, in words naming it. */
export class RunnerApiRefused extends Error {
  override readonly name = "RunnerApiRefused";
}

const HEX_SHA256 = /^[0-9a-f]{64}$/;

/** The SHA-256 of `value`, in hex: how the server keeps a runner key and a claim token. */
export const sha256Hex = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");

/** The accepted runner keys' hashes from AGENTRUN_RUNNER_KEY_HASHES (`value`): one or more SHA-256 hex digests, comma
 *  separated. None, or one that is not a digest, is refused in words. */
export function keyHashesOf(value: string | undefined, name: string): readonly string[] {
  const hashes = (value ?? "").split(",").map((one) => one.trim().toLowerCase()).filter(Boolean);
  if (hashes.length === 0) throw new RunnerApiRefused(`${name} names no runner key: set it to the SHA-256 (hex) of each runner key the server takes, comma separated`);
  const bad = hashes.filter((one) => !HEX_SHA256.test(one));
  if (bad.length > 0) throw new RunnerApiRefused(`${name} holds ${bad.length} entr${bad.length === 1 ? "y" : "ies"} that are not a SHA-256 in hex (64 characters 0-9a-f): give the digest of each runner key, never the key`);
  return [...new Set(hashes)];
}

/** Which accepted key `authorization` (a request's header) bears, as the hash the server holds of it; undefined for none.
 *  Every hash is compared, in constant time, whichever matches. */
export function runnerKeyOf(authorization: string | undefined, hashes: readonly string[]): string | undefined {
  const match = /^Bearer ([A-Za-z0-9._~+/=-]{16,512})$/.exec(authorization ?? "");
  if (!match) return undefined;
  const given = Buffer.from(sha256Hex(match[1]!), "hex");
  let found: string | undefined;
  for (const hash of hashes) if (timingSafeEqual(given, Buffer.from(hash, "hex"))) found = hash;
  return found;
}

/** A new claim token (32 random bytes, base64url) and its hash, which is all the store keeps. */
export function mintClaimToken(): { readonly token: string; readonly hash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: sha256Hex(token) };
}

/** Whether `token` reads as one mintClaimToken makes: checked before it is hashed and looked for. */
export const isClaimToken = (token: unknown): token is string => typeof token === "string" && /^[A-Za-z0-9_-]{43}$/.test(token);

/** The sources the API takes requests from: AGENTRUN_RUNNER_HOSTS' IPv4 addresses and blocks, and its host names, each
 *  resolved to its addresses (kept for RESOLVED_MS). Every other source is refused. */
export interface RunnerSources {
  allows(remoteAddress: string | undefined): Promise<boolean>;
  /** What it was given, for the start line: the entries it reads, never resolved. */
  readonly entries: readonly string[];
}

/** How long a host name's addresses are kept before it is resolved again. */
const RESOLVED_MS = 30_000;

/** The source's IPv4 address as a number: dotted, or IPv4-mapped IPv6 (`::ffff:a.b.c.d`); undefined for anything else. */
function ipv4Source(remoteAddress: string | undefined): number | undefined {
  if (remoteAddress === undefined) return undefined;
  const plain = remoteAddress.startsWith("::ffff:") ? remoteAddress.slice("::ffff:".length) : remoteAddress;
  return ipv4Of(plain);
}

/** The sources AGENTRUN_RUNNER_HOSTS (`value`) names. None is refused in words: an API that takes every source would make a
 *  runner key copied off the private network as good as one on it. */
export function runnerSourcesOf(value: string | undefined, name: string, resolve: (host: string) => Promise<readonly string[]> = resolveAll): RunnerSources {
  const entries = (value ?? "").split(",").map((one) => one.trim().toLowerCase()).filter(Boolean);
  const addresses = new Set(entries.map(ipv4Of).filter((one): one is number => one !== undefined));
  const blocks = entries.map(ipv4BlockOf).filter((one): one is Ipv4Block => one !== undefined);
  const names = entries.filter((one) => ipv4Of(one) === undefined && ipv4BlockOf(one) === undefined && isLiveHost(one));
  if (addresses.size === 0 && blocks.length === 0 && names.length === 0) throw new RunnerApiRefused(`${name} names no runner host: the runner API takes requests only from its runners' hosts (host names, IPv4 addresses or IPv4 blocks, comma separated)`);
  const resolved = new Map<string, { at: number; addresses: Promise<ReadonlySet<number>> }>();
  const addressesOf = (host: string): Promise<ReadonlySet<number>> => {
    const kept = resolved.get(host);
    if (kept && Date.now() - kept.at < RESOLVED_MS) return kept.addresses;
    const fresh = resolve(host).then((found) => new Set(found.map(ipv4Source).filter((one): one is number => one !== undefined)), () => new Set<number>());
    resolved.set(host, { at: Date.now(), addresses: fresh });
    return fresh;
  };
  return {
    entries,
    async allows(remoteAddress) {
      const source = ipv4Source(remoteAddress);
      if (source === undefined) return false;
      if (addresses.has(source) || blocks.some((block) => inBlock(source, block))) return true;
      for (const host of names) if ((await addressesOf(host)).has(source)) return true;
      return false;
    },
  };
}

async function resolveAll(host: string): Promise<readonly string[]> {
  return (await lookup(host, { all: true, family: 4 })).map((one) => one.address);
}
