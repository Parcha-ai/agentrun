// A page from a public host only, so a page-steered agent never reaches the owner's private network: every hop's name
// is resolved once, each address it resolves to is checked, and the connection is dialled at the address checked.
// http(s) on ports 80 and 443 only, no cookies or credentials, a byte cap on the body, and the caller's signal bounds
// every hop, its name lookup included.
import dns from "node:dns/promises";
import net from "node:net";
import type { Transform } from "node:stream";
import zlib from "node:zlib";
import { Agent, buildConnector, type Dispatcher, errors as undiciErrors, fetch as undiciFetch } from "undici";
import { BrowserFailureError, refusedError } from "./custody.js";
import { browserFailure } from "./failures.js";

/** A read that failed on its way, not a refusal: a name that resolved to no address, or a body that ended short of the
 *  length its host stated. The same read may pass when made again (the name resolves, the connection holds), so it is
 *  retryable, and a caller that makes a failed download again but never a refused one (a media job's collect) does. */
const unreadError = (message: string): BrowserFailureError => new BrowserFailureError(browserFailure("command_failed", message, { retryable: true }));

/** 0.0.0.0/8 this network, 10/8, 100.64/10 carrier-grade, 127/8, 169.254/16 link-local, 172.16/12, 192.0.0.0/24
 *  protocol assignments, 192.168/16, 198.18/15 benchmarking, 224/4 multicast and 240/4 reserved (the broadcast address
 *  included). */
const V4_PRIVATE: ReadonlyArray<readonly [number, number]> = [[0x00000000, 8], [0x0a000000, 8], [0x64400000, 10], [0x7f000000, 8], [0xa9fe0000, 16], [0xac100000, 12], [0xc0000000, 24], [0xc0a80000, 16], [0xc6120000, 15], [0xe0000000, 4], [0xf0000000, 4]];
/** ::/8 reserved by the IETF (the unspecified and loopback addresses, IPv4-compatible ones, and the NAT64 prefixes
 *  64:ff9b::/96 and 64:ff9b:1::/48), 2001::/32 Teredo (a relay delivers it to the IPv4 address its last 32 bits hide,
 *  so it is refused whole), fc00::/7 unique-local, fe80::/10 link-local, fec0::/10 site-local and ff00::/8 multicast.
 *  An IPv4-mapped address (::ffff:0:0/96) is checked as the IPv4 address it carries. */
const V6_PRIVATE: ReadonlyArray<readonly [string, number]> = [["::", 8], ["2001::", 32], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8]];
const v4 = (ip: string) => ip.split(".").reduce((n, octet) => n * 256 + Number(octet), 0);
/** An IPv6 address's eight 16-bit groups, read through the URL parser's canonical form; null when it does not parse
 *  (a zone index among them). */
function v6Groups(ip: string): number[] | null {
  let canonical: string;
  try { canonical = new URL(`http://[${ip}]/`).hostname.slice(1, -1); } catch { return null; }
  const groups = (part: string) => (part ? part.split(":").map((group) => parseInt(group, 16)) : []);
  if (!canonical.includes("::")) return groups(canonical);
  const [head, tail] = canonical.split("::").map(groups) as [number[], number[]];
  return [...head, ...new Array<number>(8 - head.length - tail.length).fill(0), ...tail];
}
const inV6 = (groups: number[], base: number[], bits: number) =>
  groups.every((group, i) => { const span = Math.max(0, Math.min(16, bits - 16 * i)); const mask = (0xffff << (16 - span)) & 0xffff; return (group & mask) === (base[i]! & mask); });
/** The environment variable listing the hosting cluster's own internal ranges: comma-separated CIDRs (an address alone is
 *  one host) that are public address space on paper but internal where the server runs, such as a
 *  managed Kubernetes cluster's Service range. Its value replaces the default; unset or blank, the default holds. */
const CLUSTER_INTERNAL_CIDRS_ENV = "CLUSTER_INTERNAL_CIDRS";
/** GKE's default Service range: Google-owned space that is never routed publicly, where in-cluster names resolve. */
const DEFAULT_CLUSTER_INTERNAL_CIDRS = "34.118.224.0/20";
type ClusterRanges = { v4: Array<readonly [number, number]>; v6: Array<readonly [number[], number]> };
let parsedClusterRanges: { value: string; ranges: ClusterRanges | null } | undefined;
/** One CIDR (or a lone address) as its base and prefix length; null when it is not one, or when it sets bits past its
 *  prefix (a typo such as `34.118.236.1/20` is refused, not read as a wider or narrower range). */
function clusterRange(entry: string): { family: 4; base: number; bits: number } | { family: 6; groups: number[]; bits: number } | null {
  const [address, prefix, extra] = entry.split("/");
  if (extra !== undefined || !address) return null;
  const family = net.isIPv4(address) ? 4 : net.isIPv6(address) ? 6 : 0;
  if (!family) return null;
  const width = family === 4 ? 32 : 128;
  const bits = prefix === undefined ? width : /^\d{1,3}$/.test(prefix) ? Number(prefix) : NaN;
  if (!(bits >= 0 && bits <= width)) return null;
  if (family === 4) {
    const base = v4(address);
    return base % 2 ** (32 - bits) === 0 ? { family, base, bits } : null;
  }
  const groups = v6Groups(address);
  if (!groups) return null;
  const hostBits = groups.some((group, i) => { const span = Math.max(0, Math.min(16, bits - 16 * i)); return (group & ~(0xffff << (16 - span)) & 0xffff) !== 0; });
  return hostBits ? null : { family, groups, bits };
}
/** The cluster's internal ranges, read from this process's environment at each use (CLUSTER_INTERNAL_CIDRS_ENV); null when
 *  the value holds an entry that is not a CIDR, or names none, so a bad setting refuses every address instead of opening
 *  one. */
function clusterInternalRanges(): ClusterRanges | null {
  const value = process.env[CLUSTER_INTERNAL_CIDRS_ENV]?.trim() || DEFAULT_CLUSTER_INTERNAL_CIDRS;
  if (parsedClusterRanges?.value === value) return parsedClusterRanges.ranges;
  let ranges: ClusterRanges | null = { v4: [], v6: [] };
  for (const entry of value.split(",").map((part) => part.trim()).filter(Boolean)) {
    const range = clusterRange(entry);
    if (!range) { ranges = null; break; }
    if (range.family === 4) ranges.v4.push([range.base, range.bits]);
    else ranges.v6.push([range.groups, range.bits]);
  }
  // A value of separators alone names no range: as malformed as a bad entry, never an empty list.
  if (ranges && !ranges.v4.length && !ranges.v6.length) ranges = null;
  parsedClusterRanges = { value, ranges };
  return ranges;
}
const inV4 = (ip: string, base: number, bits: number) => Math.floor(v4(ip) / 2 ** (32 - bits)) === Math.floor(base / 2 ** (32 - bits));
/** Any address but a public unicast one, v4 and v6 (see V4_PRIVATE and V6_PRIVATE), or one in the hosting cluster's
 *  internal ranges (CLUSTER_INTERNAL_CIDRS_ENV); what does not parse as one too. The one address judgment every
 *  outbound guard here uses: web_fetch, web_save, the webhook and the MCP, calendar and feed checks. */
export function isPrivateAddress(ip: string): boolean {
  const cluster = clusterInternalRanges();
  if (!cluster) return true;
  if (net.isIPv4(ip)) return V4_PRIVATE.some(([base, bits]) => inV4(ip, base, bits)) || cluster.v4.some(([base, bits]) => inV4(ip, base, bits));
  const groups = net.isIPv6(ip) ? v6Groups(ip) : null;
  if (!groups) return true;
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) return isPrivateAddress([groups[6]! >> 8, groups[6]! & 0xff, groups[7]! >> 8, groups[7]! & 0xff].join("."));
  // 6to4 (2002::/16, RFC 3056) carries an IPv4 address in its next 32 bits, which a relay delivers to: judged as that one.
  if (groups[0] === 0x2002) return isPrivateAddress([groups[1]! >> 8, groups[1]! & 0xff, groups[2]! >> 8, groups[2]! & 0xff].join("."));
  return V6_PRIVATE.some(([base, bits]) => inV6(groups, v6Groups(base)!, bits)) || cluster.v6.some(([base, bits]) => inV6(groups, base, bits));
}

/** Answers `address` for any name: the address a request was checked against is the one it connects to. */
export const pinnedLookup = (address: string) => (_host: string, options: { all?: boolean }, callback: (...args: any[]) => void): void => {
  const family = net.isIPv6(address) ? 6 : 4;
  if (options?.all) callback(null, [{ address, family }]);
  else callback(null, address, family);
};

export const PUBLIC_MAX_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const PORTS = new Set(["", "80", "443"]);

/** `work()`'s answer, or the signal's reason as soon as it aborts: a resolver that never answers cannot outlast the
 *  caller. A signal already aborted starts no work. */
function untilAborted<T>(work: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work();
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    work().then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export type PublicFetchOptions = {
  /** Every address a name resolves to; default the system resolver. */
  lookup?: (host: string) => Promise<string[]>;
  /** Default undici's fetch, dialled through the pinned lookup. */
  fetchImpl?: (url: URL, init: Record<string, unknown>) => Promise<Response>;
  signal?: AbortSignal;
  /** Default 5 MiB. */
  maxBytes?: number;
  /** Refuse http as well, on the first hop and at every redirect: https only. Default false. */
  httpsOnly?: boolean;
  /** The most redirects followed, a whole number from 0 to 5; with 0 any redirect is refused before its target is
   *  dialled. Default 5. */
  maxRedirects?: number;
  /** Asked with each redirect's target (its href) once that hop's checks pass, before it is dialled; never with the
   *  first hop. What it throws ends the fetch there, the target unsent, as it was thrown. The signal bounds it. */
  beforeRedirect?: (url: string) => void | Promise<void>;
  /** The User-Agent every hop sends, the first and each redirect's. Default `pi-browser`. */
  userAgent?: string;
};

/** The answer that ended the redirects: its URL, status and type, and its body when it is a 2xx text answer. `cut` when
 *  that body is only its first `maxBytes` (publicFetch's `cut`): the rest was not read. `reset` when that body had no
 *  length, chunking or coding to end it, only its connection's close, and the connection was reset before its host
 *  closed it: the body is what came, and it may end early. */
export type PublicAnswer = { url: string; status: number; contentType: string; body: string | null; cut?: true; reset?: true };

/** The content types read as text: any text/*, application/json and application/xml, and any application/<name>+xml
 *  or application/<name>+json (atom, rss, xhtml, ld+json), so a site's feed reads like its pages. Anything else (a PDF,
 *  a zip, octet-stream, an image/svg+xml) is refused. */
const TEXT_TYPE = /^(text\/|application\/(json|xml|[\w.!#$&^-]+\+(xml|json)\b))/i;
/** What publicFetch's refusal of a 2xx body that is not text says of it: the type it was served as, and whether it is a
 *  PDF (its type says so, or its bytes start %PDF- under a text type). A caller names the next step from this fact,
 *  never from the refusal's words. */
export type NotText = { contentType: string; pdf: boolean };
/** publicFetch's refusal of a 2xx body that is not text: a refusal like any other (failure.code "refused"), carrying
 *  `notText`. */
export class NotTextError extends BrowserFailureError {
  override name = "NotTextError";
  constructor(readonly notText: NotText, message: string) { super(browserFailure("refused", message)); }
}
const PDF_TYPE = /^application\/(x-)?pdf\s*(;|$)/i;
/** A PDF's first bytes, "%PDF-": a body that starts with them is a PDF whatever type it was served as. */
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d];
const startsPdf = (bytes: Uint8Array): boolean => PDF_MAGIC.every((byte, at) => bytes[at] === byte);
/** The refusal of `bytes` served as text when they are a PDF's; nothing when they are not. */
function refusePdfBytes(bytes: Uint8Array, contentType: string): void {
  if (startsPdf(bytes)) throw new NotTextError({ contentType, pdf: true }, `refused: the body is a PDF (it starts %PDF-), not text, though its type says ${contentType}`);
}
/** The types whose own <meta> may name their charset: HTML and XHTML. */
const HTML_TYPE = /^(text\/html|application\/xhtml\+xml)\s*(;|$)/i;
/** How far into a page a <meta> charset counts: the first 1024 bytes, as a browser's prescan reads. */
const PRESCAN_BYTES = 1024;

/** The charset a `charset=` parameter in `words` names (a Content-Type, or a <meta http-equiv> tag's content), quotes
 *  taken off; undefined when there is none. */
const charsetParam = (words: string): string | undefined => /(?:^|[;\s])charset\s*=\s*["']?([^"';\s]+)/i.exec(words)?.[1];

/** A decoder for `label`, or undefined when no encoding goes by it. A page's <meta> naming UTF-16 is read as UTF-8, as a
 *  browser does: a page whose bytes are UTF-16 could not have spelled the tag in ASCII. */
function decoderFor(label: string | undefined, fromMeta: boolean): TextDecoder | undefined {
  if (label === undefined) return undefined;
  let decoder: TextDecoder;
  try { decoder = new TextDecoder(label); } catch { return undefined; }
  return fromMeta && decoder.encoding.startsWith("utf-16") ? new TextDecoder("utf-8") : decoder;
}

/** A decoder for the charset an HTML page's own <meta> names in its first 1024 bytes: the first `<meta charset>` or
 *  `<meta http-equiv="Content-Type" content="...; charset=...">` whose label an encoding goes by, as a browser's
 *  prescan takes it. A tag inside a comment is not read. Undefined when none does. */
function metaDecoder(bytes: Uint8Array): TextDecoder | undefined {
  // latin1 maps each byte to one char: an ASCII tag reads the same whatever the page's charset. A comment, and one left
  // open at the scan's end, is dropped first.
  const head = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, PRESCAN_BYTES)).toString("latin1").replace(/<!--[\s\S]*?(?:-->|$)/g, "");
  for (const [tag] of head.matchAll(/<meta\b[^>]*>/gi)) {
    const attributes = new Map<string, string>();
    for (const [, name, double, single, bare] of tag.slice(5).matchAll(/([^\s"'>/=]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
      const key = name!.toLowerCase();
      if (!attributes.has(key)) attributes.set(key, (double ?? single ?? bare ?? "").trim());
    }
    const charset = attributes.get("charset");
    const said = charset ? charset : attributes.get("http-equiv")?.toLowerCase() === "content-type" ? charsetParam(attributes.get("content") ?? "") : undefined;
    const decoder = decoderFor(said, true);
    if (decoder) return decoder;
  }
  return undefined;
}

/** The encoding a page's byte order mark names (UTF-8, UTF-16LE, UTF-16BE), or undefined with none. */
function bomEncoding(bytes: Uint8Array): string | undefined {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return "utf-8";
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
  return undefined;
}

/** A text page's `bytes` as text, decoded as a browser decodes it: by its byte order mark, else its Content-Type's
 *  `charset`, else (an HTML page) its <meta> charset in the first 1024 bytes, else UTF-8. A label no encoding goes by is
 *  passed over for the next. The mark itself is not kept. Bytes the charset cannot read become U+FFFD. Of a body `cut`
 *  short, a character the cut splits is left out, never decoded as U+FFFD: the decoder is not flushed at the end. */
function pageText(bytes: Uint8Array, contentType: string, cut = false): string {
  const bom = bomEncoding(bytes);
  const decoder = (bom ? new TextDecoder(bom) : undefined) ?? decoderFor(charsetParam(contentType), false) ?? (HTML_TYPE.test(contentType) ? metaDecoder(bytes) : undefined) ?? new TextDecoder("utf-8");
  return cut ? decoder.decode(bytes, { stream: true }) : decoder.decode(bytes);
}

/** The answer that ended the redirects, as `publicDownload` gives it: its URL, status and type, and its bytes when it is a
 *  2xx answer (an empty array for a 2xx with no body); `cut` (publicHead's only) when its `bytes` are only its first
 *  `maxBytes`, the rest unread. */
export type PublicFile = { url: string; status: number; contentType: string; bytes: Uint8Array | null; cut?: true };

const MIB = 1024 * 1024;

/** The options checked before any lookup: `maxBytes` (default 5 MiB) a whole number of bytes above 0, and
 *  `maxRedirects` a whole number from 0 to 5. */
function capOf(options: PublicFetchOptions): number {
  const maxBytes = options.maxBytes ?? PUBLIC_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError(`maxBytes must be a whole number of bytes above 0, not ${maxBytes}`);
  const redirects = options.maxRedirects ?? MAX_REDIRECTS;
  if (!Number.isSafeInteger(redirects) || redirects < 0 || redirects > MAX_REDIRECTS) throw new RangeError(`maxRedirects must be a whole number from 0 to ${MAX_REDIRECTS}, not ${redirects}`);
  return maxBytes;
}

type Lookup = (host: string) => Promise<string[]>;
const systemLookup: Lookup = async (host) => (await dns.lookup(host, { all: true })).map((a) => a.address);

/** One hop's checks before it is dialled: its name is not a local one, every address it resolves to is public, and its
 *  port is 80 or 443. Answers the addresses, the first of which the hop dials; throws the refusal otherwise. */
async function hopAddresses(target: URL, lookup: Lookup, signal: AbortSignal | undefined): Promise<string[]> {
  const host = target.hostname.replace(/^\[|\]$/g, "");
  // Trailing dots name the same host (WHATWG keeps them): the name checks read the host without any.
  const name = host.replace(/\.+$/, "");
  if (name === "localhost" || name.endsWith(".localhost") || name.endsWith(".local") || name.endsWith(".internal")) throw refusedError(`refused: ${host} is not a public host`);
  // The port before the name is looked up: a port no answer could make allowed is refused at once, never a read to make
  // again because its name happened to resolve to nothing.
  if (!PORTS.has(target.port)) throw refusedError(`refused: port ${target.port} is not 80 or 443`);
  const addresses = net.isIP(host) ? [host] : await untilAborted(() => lookup(host), signal);
  if (!addresses.length) throw unreadError(`${host} resolved to no address`);
  if (addresses.some(isPrivateAddress)) throw refusedError(`refused: ${host} is not a public host`);
  signal?.throwIfAborted();
  return addresses;
}

/** One hop's URL checks, before its name is resolved: its scheme matches `scheme`, and it holds no user name or password
 *  (no credentials go out, and undici's own refusal of such a URL quotes it whole). `redirected` when the hop is a
 *  redirect's target. The refusal never quotes the URL. */
function hopUrl(target: URL, [scheme, schemeName]: readonly [RegExp, string], redirected: boolean): void {
  if (!scheme.test(target.protocol)) throw refusedError(redirected ? `refused: a redirect left ${schemeName}` : `refused: ${target.protocol} is not ${schemeName}`);
  if (target.username || target.password) throw refusedError(`refused: ${redirected ? "a redirect to a URL holding" : "the URL holds"} a user name or password`);
}

/** Whether publicFetch's first hop would be dialled for `url`: hopUrl's and hopAddresses' checks, http(s), with nothing
 *  sent. Resolves when it passes; throws publicFetch's own refusal when it does not. */
export async function publicCheck(url: string, options: { lookup?: Lookup; signal?: AbortSignal } = {}): Promise<void> {
  const target = new URL(url);
  hopUrl(target, [/^https?:$/, "http(s)"], false);
  await hopAddresses(target, options.lookup ?? systemLookup, options.signal);
}

/** An encoded body that ended before its coding's own end (gzip's trailer, the last block of a deflate, brotli or zstd stream):
 *  the connection that delimited it closed partway, which undici's fetch takes for the body's end, since it decodes
 *  leniently, as cURL does. */
class EncodedBodyCut extends Error {
  constructor(readonly coding: string) {
    super(`the ${coding} stream ended before its end`);
  }
}

/** A strict decoder (its stream's end required) for each single coding undici's fetch decodes. deflate is read as
 *  undici reads it: zlib-wrapped when its first byte's low four bits are 8, raw otherwise. zstd's window is held to
 *  undici's own limit (2^23 bytes, RFC 9659's), so this decoder never sets aside more for a frame than undici's would. */
const STRICT_DECODERS = new Map<string, (first: number) => Transform>([
  ["gzip", () => zlib.createGunzip()],
  ["x-gzip", () => zlib.createGunzip()],
  ["br", () => zlib.createBrotliDecompress()],
  ["deflate", (first) => ((first & 0x0f) === 0x08 ? zlib.createInflate() : zlib.createInflateRaw())],
  ["zstd", () => zlib.createZstdDecompress({ params: { [zlib.constants.ZSTD_d_windowLogMax]: 23 } })],
]);

/** A reply's headers as undici hands them to a handler: lower-case names, a repeated one's values in a list. */
type ReplyHeaders = Record<string, string | string[] | undefined>;

/** The one coding a 2xx reply delimited by its connection's close (no content-length, no transfer-encoding) names, when
 *  undici decodes it; else undefined. A reply naming more than one coding, or one undici does not decode, is not held. */
function closeDelimitedCoding(status: number, headers: ReplyHeaders): string | undefined {
  if (status < 200 || status > 299 || status === 204 || status === 205) return undefined;
  if (headers["content-length"] !== undefined || headers["transfer-encoding"] !== undefined) return undefined;
  const said = headers["content-encoding"];
  if (said === undefined) return undefined;
  const codings = (Array.isArray(said) ? said.join(",") : said).toLowerCase().split(",");
  const coding = codings.length === 1 ? codings[0]!.trim() : undefined;
  return coding && STRICT_DECODERS.has(coding) ? coding : undefined;
}

/** A response handler that holds a close-delimited encoded reply (closeDelimitedCoding) to its coding's own end: the
 *  bytes on the wire go, as they come, to a strict decoder whose output is dropped too, and when the reply ends
 *  before that decoder's stream does, the body fails with EncodedBodyCut instead of ending. Any other error of that
 *  decoder leaves the reply as undici reads it. The decoder is destroyed when the reply errs, is aborted or cancelled
 *  (a read cut by its cap included), and once it has ended. A reply with no body byte is not held. Every other call
 *  goes on to the handler it wraps as it came. */
class EncodedEnding implements Dispatcher.DispatchHandler {
  #coding: string | undefined;
  #decoder: Transform | undefined;
  #failed: (Error & { code?: unknown }) | undefined;

  constructor(private readonly handler: Dispatcher.DispatchHandler) {}

  onRequestStart(controller: Dispatcher.DispatchController, context: unknown): void {
    this.handler.onRequestStart?.(controller, context);
  }

  onRequestUpgrade(controller: Dispatcher.DispatchController, status: number, headers: ReplyHeaders, socket: Parameters<NonNullable<Dispatcher.DispatchHandler["onRequestUpgrade"]>>[3]): void {
    this.handler.onRequestUpgrade?.(controller, status, headers, socket);
  }

  onRequestSent(): void {
    this.handler.onRequestSent?.();
  }

  onResponseStart(controller: Dispatcher.DispatchController, status: number, headers: ReplyHeaders, statusMessage?: string): void {
    this.#coding = closeDelimitedCoding(status, headers);
    this.handler.onResponseStart?.(controller, status, headers, statusMessage);
  }

  onResponseData(controller: Dispatcher.DispatchController, chunk: Buffer): void {
    if (this.#coding && !this.#failed && chunk.length) {
      if (!this.#decoder) {
        const decoder = STRICT_DECODERS.get(this.#coding)!(chunk[0]!);
        decoder.on("data", () => undefined);
        decoder.on("error", (error: Error) => { this.#failed = error; });
        this.#decoder = decoder;
      }
      this.#decoder.write(chunk);
    }
    this.handler.onResponseData?.(controller, chunk);
  }

  onResponseEnd(controller: Dispatcher.DispatchController, trailers: ReplyHeaders): void {
    const decoder = this.#decoder;
    if (!decoder) return this.handler.onResponseEnd?.(controller, trailers);
    const settle = () => {
      decoder.destroy();
      if (this.#failed?.code === "Z_BUF_ERROR") this.handler.onResponseError?.(controller, new EncodedBodyCut(this.#coding!));
      else this.handler.onResponseEnd?.(controller, trailers);
    };
    if (this.#failed) return settle();
    decoder.once("end", settle);
    decoder.once("error", settle);
    decoder.end();
  }

  onResponseError(controller: Dispatcher.DispatchController, error: Error): void {
    this.#decoder?.destroy();
    this.handler.onResponseError?.(controller, error);
  }
}

/** The interceptor publicFetch's hops compose onto the Agent that dials them: the response side alone (EncodedEnding);
 *  the request and its dial pass through as they are. */
const encodedEndings: Dispatcher.DispatcherComposeInterceptor = (dispatch) => (opts, handler) => dispatch(opts, new EncodedEnding(handler));

/** How a hop's connection ended, as its socket saw it: `ended` once its host closed it (a FIN), `reset` when it was reset
 *  before that. A reset that comes after the host's FIN ends nothing the reply carried. */
export type SocketEnding = { ended: boolean; reset: boolean };

/** `socket`'s ending (SocketEnding), kept as it goes. Its two listeners come off when the socket closes, so a connection
 *  kept alive for many requests holds one pair. */
export function endingOf(socket: net.Socket): SocketEnding {
  const ending: SocketEnding = { ended: false, reset: false };
  const end = () => {
    ending.ended = true;
  };
  const error = (error: Error & { code?: unknown }) => {
    if (error.code === "ECONNRESET" && !ending.ended) ending.reset = true;
  };
  socket.on("end", end).on("error", error).once("close", () => socket.off("end", end).off("error", error));
  return ending;
}

/** A hop's dispatcher: one connection at a time, dialled at `address`, the address the hop's name was checked at
 *  (pinnedLookup answers it whatever name the dial asks for), with undici's own connector defaults. Each socket it opens
 *  is tagged with its own ending (endingOf), never one shared by two sockets. `reply()` is the ending of the socket the
 *  hop's reply came on: the last one it opened, since a hop sends one request and holds one connection, and a socket that
 *  closed before its reply is never the one the reply came on. One request per dispatcher: one shared by several requests
 *  would mix their connections' endings, and `reply()` could name another request's. `onSocket`: each socket as it
 *  connects (tests). */
export function hopDispatcher(address: string, onSocket?: (socket: net.Socket) => void): { agent: Agent; reply: () => SocketEnding | undefined } {
  const connector = buildConnector({ lookup: pinnedLookup(address) });
  let last: SocketEnding | undefined;
  const agent = new Agent({
    connections: 1,
    connect: (opts, callback) => connector(opts, (error, socket) => {
      if (socket) {
        last = endingOf(socket as net.Socket);
        onSocket?.(socket as net.Socket);
      }
      // undici's connector answers a socket or an error, never both: its callback's types say either.
      if (error) callback(error, null);
      else callback(null, socket!);
    }),
  });
  return { agent, reply: () => last };
}

/**
 * The hop loop both answers share: `url` fetched from a public host, following at most 5 redirects, each hop, the first
 * and every redirect's alike, checked (hopUrl, then hopAddresses) and dialled at the address checked (a redirect's once
 * `beforeRedirect` lets it), asking for `accept`. The answer that ends the redirects goes to `answer`, which reads what
 * it needs of it; whatever it leaves unread is cancelled, and the hop's connection closed, once it returns or throws.
 * With `encodedEnding` (every reader's of a body: publicFetch, publicDownload, publicHead), a close-delimited encoded reply
 * is held to its coding's own end (EncodedEnding).
 */
async function publicHops<T>(url: string, options: PublicFetchOptions, accept: string, answer: (res: Response, target: URL, ending: SocketEnding | undefined) => Promise<T>, send: { method: string; body: Uint8Array; headers: Record<string, string> } | undefined = undefined, encodedEnding = false): Promise<T> {
  const lookup = options.lookup ?? systemLookup;
  const request = options.fetchImpl ?? ((target, init) => undiciFetch(target, init as never) as unknown as Promise<Response>);
  const scheme = options.httpsOnly ? ([/^https:$/, "https"] as const) : ([/^https?:$/, "http(s)"] as const);
  const most = options.maxRedirects ?? MAX_REDIRECTS;
  let target = new URL(url);
  for (let hop = 0; ; hop += 1) {
    hopUrl(target, scheme, hop > 0);
    const addresses = await hopAddresses(target, lookup, options.signal);
    // A redirect's target, checked, is the caller's to refuse before it is dialled (beforeRedirect).
    const ask = options.beforeRedirect;
    if (hop > 0 && ask) await untilAborted(async () => ask(target.href), options.signal);
    const pinned = hopDispatcher(addresses[0]!);
    const dispatcher = pinned.agent;
    const reader = encodedEnding ? dispatcher.compose(encodedEndings) : dispatcher;
    let res: Response | undefined;
    try {
      res = await request(target, { redirect: "manual", signal: options.signal, dispatcher: reader, ...(send ? { method: send.method, body: send.body } : {}), headers: { accept, "user-agent": options.userAgent ?? "pi-browser", ...send?.headers } });
      if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
        if (hop >= most) throw refusedError(most === 0 ? `refused: a redirect, and this ${send ? "upload" : "download"} follows none` : "refused: too many redirects");
        target = new URL(res.headers.get("location")!, target);
        continue;
      }
      return await answer(res, target, pinned.reply());
    } finally {
      // A reply refused unread (not text, an error status, a redirect) still holds its connection: close() waits
      // for it.
      await res?.body?.cancel().catch(() => undefined);
      await dispatcher.close().catch(() => undefined);
    }
  }
}

/** `reader`'s next chunk; with `signal`, ended at the signal's abort with its reason (the body cancelled), whatever the
 *  fetch does with the signal. */
const nextChunk = (reader: ReadableStreamDefaultReader<Uint8Array>, signal?: AbortSignal) =>
  signal ? untilAborted(() => reader.read(), signal).catch(async (error: unknown) => { await reader.cancel(error).catch(() => undefined); throw error; }) : reader.read();

/** `body` read whole, refused (`over`'s words) once it passes `maxBytes`: cut off while it is read, not after. With
 *  `signal`, each read also ends at the signal's abort, with its reason. The chunks are kept and joined at the end, so a
 *  body peaks at about twice its size in memory: readStated is the path for a body whose length is stated. */
async function readCapped(body: ReadableStream<Uint8Array>, maxBytes: number, over: string, signal?: AbortSignal): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (const reader = body.getReader(); ; ) {
    const { done, value } = await nextChunk(reader, signal);
    if (done) break;
    // Refused as it passes the cap, before anything read is joined: a refused body is never copied.
    if ((size += value.length) > maxBytes) { await reader.cancel(); throw refusedError(over); }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** `body`'s first `maxBytes`, and whether it went on past them (`cut`): read until it ends or passes them, then the rest
 *  cancelled unread (publicFetch's `cut`; readCapped refuses instead). `signal` as readCapped's. */
async function readUpTo(body: ReadableStream<Uint8Array>, maxBytes: number, signal?: AbortSignal): Promise<{ bytes: Buffer; cut: boolean }> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (const reader = body.getReader(); ; ) {
    const { done, value } = await nextChunk(reader, signal);
    if (done) break;
    if (size + value.length > maxBytes) {
      chunks.push(value.subarray(0, maxBytes - size));
      await reader.cancel();
      return { bytes: Buffer.concat(chunks), cut: true };
    }
    size += value.length;
    chunks.push(value);
  }
  return { bytes: Buffer.concat(chunks), cut: false };
}

/** `body`, whose host stated it is `length` bytes, read into one buffer of that length, allocated before the first chunk:
 *  the file is held once, never joined into a second copy. A chunk that runs past `length` is refused as it comes, the
 *  body cancelled; a body that ends short of it fails at its end, a read to make again (unreadError), not a refusal.
 *  `signal` as readCapped's. */
async function readStated(body: ReadableStream<Uint8Array>, length: number, signal?: AbortSignal): Promise<Uint8Array> {
  const bytes = new Uint8Array(length);
  let at = 0;
  for (const reader = body.getReader(); ; ) {
    const { done, value } = await nextChunk(reader, signal);
    if (done) break;
    if (value.length > length - at) { await reader.cancel(); throw refusedError(`refused: the file is longer than the ${length} bytes its host stated`); }
    bytes.set(value, at);
    at += value.length;
  }
  if (at !== length) throw unreadError(`the file ended at ${at} of the ${length} bytes its host stated`);
  return bytes;
}

/** The code zstd's decoder fails with when a frame declares a window over the most it may set aside: undici's limit,
 *  2^23 bytes (RFC 9659's, as STRICT_DECODERS' ZSTD_d_windowLogMax). Read from the frame's header, whatever the body's size. */
const ZSTD_WINDOW_TOO_LARGE = "ZSTD_error_frameParameter_windowTooLarge";

/** Whether a reply's body is chunked: its transfer-encoding's last coding is chunked. */
const chunkedReply = (headers: Headers): boolean => /(?:^|,)\s*chunked\s*$/i.test(headers.get("transfer-encoding") ?? "");

/**
 * What a failed body read throws, for every reader of a body (publicFetch, publicDownload, publicHead): `noun` names the
 * body ("page" or "file") and `headers` are its reply's. A body cut on its way is a read to make again (unreadError),
 * never the body, known by its cause's class or code alone, never by its words:
 * - EncodedBodyCut (EncodedEnding): it ended before its coding's own end;
 * - a length mismatch, or a connection closed or reset (UND_ERR_SOCKET, ECONNRESET) when the reply stated a
 *   content-length, encoded or not: it ended short of that length;
 * - on a chunked reply, a connection closed or reset, or undici's parser failing once the connection had ended (its
 *   HTTPParserError, with `ending` saying the host closed or reset it; or an undici that names the code,
 *   HPE_INVALID_EOF_STATE): it ended before its last chunk. A parser error while the connection is still open is a reply
 *   that broke the protocol, not one cut short, and is thrown as it came;
 * - with no stated length, a connection closed or reset: undici fails such a read when its reader is behind the socket
 *   as the connection goes (the body paused, the reply can't complete).
 * A zstd body whose frame declares a window over undici's limit (ZSTD_WINDOW_TOO_LARGE, by its decoder's code alone) is
 * refused, never retryable: the same body fails the same way whenever it is read again, and the limit stands.
 * Any other error, an abort (UND_ERR_ABORTED) included, is thrown as it came.
 */
function readFailure(error: unknown, noun: "page" | "file", headers: Headers, ending: SocketEnding | undefined): unknown {
  const cause = (error as { cause?: unknown } | null)?.cause;
  if (cause instanceof EncodedBodyCut) return unreadError(`the ${noun} ended before its ${cause.coding} stream did`);
  const code = (cause as { code?: unknown } | undefined)?.code;
  if (code === ZSTD_WINDOW_TOO_LARGE) return refusedError(`refused: the ${noun}'s zstd window is over 8 MiB`);
  const dropped = code === "UND_ERR_SOCKET" || code === "ECONNRESET";
  const said = headers.get("content-length")?.trim();
  if (code === "UND_ERR_RES_CONTENT_LENGTH_MISMATCH" || (dropped && said)) {
    return unreadError(`the ${noun} ended short of the ${said && /^\d{1,16}$/.test(said) ? `${said} bytes` : "length"} its host stated`);
  }
  const parsedToItsEnd = cause instanceof undiciErrors.HTTPParserError && (ending?.ended === true || ending?.reset === true);
  if (chunkedReply(headers) && (dropped || code === "HPE_INVALID_EOF_STATE" || parsedToItsEnd)) return unreadError(`the ${noun} ended before its last chunk`);
  if (dropped) return unreadError(`the ${noun}'s connection was cut before the ${noun} ended`);
  return error;
}

/** `read`, a body's read, its failure thrown as readFailure answers it (`ending`, its connection's). */
const readingAs = <T>(read: Promise<T>, noun: "page" | "file", headers: Headers, ending: SocketEnding | undefined): Promise<T> =>
  read.catch((error: unknown) => {
    throw readFailure(error, noun, headers, ending);
  });

/** Whether a 2xx reply's body is delimited by its connection's close and nothing else: no content-length, no
 *  transfer-encoding, and no coding (an encoded one is held to its coding's own end: EncodedEnding). */
function plainCloseDelimited(headers: Headers): boolean {
  if (headers.get("content-length") !== null || headers.get("transfer-encoding") !== null) return false;
  const coding = headers.get("content-encoding")?.trim().toLowerCase();
  return !coding || coding === "identity";
}

/** The length a 2xx reply states for the body a fetch hands over: its content-length when that is a plain count and the
 *  body is not encoded (a gzip reply's length counts the bytes on the wire, not the decoded ones); else undefined. */
function statedLength(headers: Headers): number | undefined {
  const said = headers.get("content-length")?.trim();
  if (said === undefined || !/^\d{1,16}$/.test(said)) return undefined;
  const encoding = headers.get("content-encoding")?.trim().toLowerCase();
  if (encoding && encoding !== "identity") return undefined;
  const length = Number(said);
  return Number.isSafeInteger(length) ? length : undefined;
}

/**
 * Fetches `url` from a public host, following at most 5 redirects (or `maxRedirects`), each hop resolved, checked and dialled at the
 * address checked. A 2xx answer of a text type is read whole, up to `maxBytes`, and
 * decoded by the charset it declares (pageText); another status comes back without its
 * body. Refused (`BrowserFailureError` `refused`), on the first hop or a redirect: a scheme other than http(s) (other
 * than https, with `httpsOnly`); a URL holding a user name or password; a host that is local by name or resolves to any
 * private address; a port other than 80
 * or 443; too many redirects (any, with `maxRedirects` 0); a 2xx body that is not text (NotTextError: a type that is
 * not text, or a PDF's bytes under a text type) or is over the cap. With `cut`, a
 * body over the cap is not refused: its first `maxBytes` are read and decoded (a character the cut splits dropped), the
 * rest is never read, and the answer says `cut`. A body that ends short of the content-length its host stated (unencoded)
 * fails as a read to make again (`command_failed`, retryable), not a refusal and not the page; so does an encoded body
 * with no content-length or transfer-encoding (its connection's close its end) that ends before its coding's own end
 * (gzip, x-gzip, br, deflate or zstd, the reply's one coding: EncodedEnding). A body with no length, chunking or coding
 * whose connection was reset before its host closed it is kept as it came, and the answer says `reset`. Nothing is
 * fetched again. `signal` ends the fetch
 * at any point, a hop's name lookup included (it rejects with the signal's reason), and an aborted hop is never dialled.
 */
export async function publicFetch(url: string, options: PublicFetchOptions & { cut?: boolean } = {}): Promise<PublicAnswer> {
  const maxBytes = capOf(options);
  return publicHops(url, options, "text/html,text/plain;q=0.9,*/*;q=0.1", async (res, target, ending) => {
    const contentType = res.headers.get("content-type") ?? "";
    if (!res.ok) return { url: target.href, status: res.status, contentType, body: null };
    // A 2xx with no body at all (204, 205) is an empty page, whatever type it names.
    if (!res.body) return { url: target.href, status: res.status, contentType, body: "" };
    if (!TEXT_TYPE.test(contentType)) throw new NotTextError({ contentType, pdf: PDF_TYPE.test(contentType) }, `refused: ${contentType || "an unknown content type"} is not text`);
    // A body cut on its way is a read to make again (unreadError), never the page: undici's own fetch fails it as it
    // reads, and readFailure answers it by its cause's class or code. A fetch that hands such a body over whole is held
    // to its length here (`short`): an unencoded reply's alone (statedLength), an encoded one's content-length counting
    // the bytes on the wire, not the ones read. A close-delimited encoded reply is held to its coding's own end on the
    // way in (EncodedEnding).
    const length = statedLength(res.headers);
    const reading = <T>(read: Promise<T>): Promise<T> => readingAs(read, "page", res.headers, ending);
    // A reply with nothing but its connection's close to end it, whose connection was reset before its host closed it:
    // undici reads that reset as the reply's end, so bytes still on their way are lost and nothing says so. Its bytes
    // are kept, and the answer says `reset`: it may end early. HTTP/1.1 can't tell a whole page from a short one here,
    // so a host that resets every connection after a whole page is marked too.
    const resetEnded = (): { reset?: true } => (plainCloseDelimited(res.headers) && ending?.reset === true ? { reset: true } : {});
    const short = (read: number): void => {
      if (length !== undefined && read < length) throw unreadError(`the page ended at ${read} of the ${length} bytes its host stated`);
    };
    if (options.cut) {
      const { bytes, cut } = await reading(readUpTo(res.body, maxBytes));
      // Cut by its own cap, the rest left unread: no short body, whatever its stated length.
      if (!cut) short(bytes.length);
      refusePdfBytes(bytes, contentType);
      if (!cut) return { url: target.href, status: res.status, contentType, body: pageText(bytes, contentType), ...resetEnded() };
      return { url: target.href, status: res.status, contentType, body: pageText(bytes, contentType, true), cut: true };
    }
    const body = await reading(readCapped(res.body, maxBytes, `refused: the page is over ${maxBytes === PUBLIC_MAX_BYTES ? "5 MiB" : `${maxBytes} bytes`}`));
    short(body.length);
    refusePdfBytes(body, contentType);
    return { url: target.href, status: res.status, contentType, body: pageText(body, contentType), ...resetEnded() };
  }, undefined, true);
}

/**
 * Downloads `url` from a public host: publicFetch's hops and refusals (scheme, user name or password, local or private host, port, redirects,
 * the signal), with any content type accepted and the body kept as bytes, up to `maxBytes` (default 5 MiB). A 2xx answer
 * is read whole; another status comes back with `bytes` null. A body over the cap is refused (`refused: the file is over
 * <cap>`): before a byte is read when its content-length says so, else as soon as it passes it. A body whose length its
 * host states (an unencoded reply's content-length) is read into one buffer of that length, so it is held once; one longer
 * than stated is refused as it runs past it, one shorter at its end. With no stated length the chunks are joined at the
 * end, about twice the file's size at the peak. `signal` ends the body's read too, with its reason. A file is never cut:
 * one over the cap is refused whatever else the options carry (a file's first bytes alone are publicHead's). A body cut
 * on its way (short of its stated length, before its last chunk or its coding's end, its connection cut) fails as a read
 * to make again (`command_failed`, retryable: readFailure), as publicFetch's does; an encoded one with no length is held
 * to its coding's own end (EncodedEnding). A body with no length, chunking or coding has nothing but its connection's
 * close to end it: one whose connection was reset is answered as it came, since HTTP/1.1 can't tell it whole or short.
 */
export async function publicDownload(url: string, options: PublicFetchOptions = {}): Promise<PublicFile> {
  const maxBytes = capOf(options);
  const over = `refused: the file is over ${maxBytes % MIB === 0 ? `${maxBytes / MIB} MiB` : `${maxBytes} bytes`}`;
  return publicHops(url, options, "*/*", async (res, target, ending) => {
    const contentType = res.headers.get("content-type") ?? "";
    if (!res.ok) return { url: target.href, status: res.status, contentType, bytes: null };
    if (!res.body) return { url: target.href, status: res.status, contentType, bytes: new Uint8Array(0) };
    const declared = Number(res.headers.get("content-length") ?? Number.NaN);
    if (Number.isFinite(declared) && declared > maxBytes) throw refusedError(over);
    // A stated length (at most the cap, checked above): the bytes read into one buffer of it. None: the chunks joined at
    // the end, about twice the file's size at its peak.
    const length = statedLength(res.headers);
    if (length !== undefined) return { url: target.href, status: res.status, contentType, bytes: await readingAs(readStated(res.body, length, options.signal), "file", res.headers, ending) };
    const body = await readingAs(readCapped(res.body, maxBytes, over, options.signal), "file", res.headers, ending);
    return { url: target.href, status: res.status, contentType, bytes: new Uint8Array(body.buffer, body.byteOffset, body.byteLength) };
  }, undefined, true);
}

/**
 * The first `maxBytes` (default 5 MiB) of `url` on a public host, as publicDownload reads it (its hops and refusals, any
 * content type, `bytes` null for a status other than 2xx), for a caller that needs only a file's start (a header): a
 * body over the cap is not refused, its first `maxBytes` come back, the rest is never read, and the answer says `cut`.
 * A body cut on its way before its first `maxBytes` came fails as publicDownload's does (readFailure); one cut by its own
 * cap is not cut on its way. A body with nothing but its connection's close to end it is answered as publicDownload
 * answers it.
 */
export async function publicHead(url: string, options: PublicFetchOptions = {}): Promise<PublicFile> {
  const maxBytes = capOf(options);
  return publicHops(url, options, "*/*", async (res, target, ending) => {
    const contentType = res.headers.get("content-type") ?? "";
    if (!res.ok) return { url: target.href, status: res.status, contentType, bytes: null };
    if (!res.body) return { url: target.href, status: res.status, contentType, bytes: new Uint8Array(0) };
    const { bytes, cut } = await readingAs(readUpTo(res.body, maxBytes, options.signal), "file", res.headers, ending);
    const head = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return cut ? { url: target.href, status: res.status, contentType, bytes: head, cut: true } : { url: target.href, status: res.status, contentType, bytes: head };
  }, undefined, true);
}

/** What publicUpload answers: the URL the bytes were sent to and the status its host answered. */
export type PublicUpload = { url: string; status: number };

/**
 * Uploads `bytes` to `url` on a public host, as one PUT: publicFetch's checks of its one hop (a user name or password,
 * a local or private host, a port, the signal), https only, and no redirect followed, so the bytes go to the URL given
 * or nowhere (a redirect is refused before its target is dialled). `contentType`, when given, is sent as the body's
 * type; else none is. The answer's body is not read; its status comes back for the caller to judge, an error status
 * included.
 */
export async function publicUpload(url: string, bytes: Uint8Array, options: Omit<PublicFetchOptions, "maxBytes" | "httpsOnly" | "maxRedirects" | "beforeRedirect"> & { contentType?: string } = {}): Promise<PublicUpload> {
  const { contentType, ...rest } = options;
  return publicHops(url, { ...rest, httpsOnly: true, maxRedirects: 0 }, "*/*", async (res, target) => ({ url: target.href, status: res.status }), { method: "PUT", body: bytes, headers: contentType ? { "content-type": contentType } : {} });
}
