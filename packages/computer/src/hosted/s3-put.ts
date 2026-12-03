// One object put to S3-compatible storage with AWS Signature Version 4, for a vendor whose image builds read their
// context from it (Daytona's declarative build: its push access hands out short-lived keys for one bucket). Security
// code: the keys sign the request and go nowhere else. No header, key, token or answer body ever reaches an error's
// words, a log or a note; a refusal is said by its status and the S3 error code alone (an S3 SignatureDoesNotMatch body
// echoes the canonical request, the session token in it).
import { createHash, createHmac } from "node:crypto";
import { HostError } from "../host.js";

/** What signs a request: an access key, its secret, the session token of temporary keys, and the region and service. */
export interface SigV4Key {
	accessKey: string;
	secret: string;
	sessionToken?: string;
	region: string;
	service: string;
}

/** A request to sign: its method and URL, the headers it sends besides host, x-amz-date and the token, and its body's sha256 (hex). */
export interface SigV4Request {
	method: string;
	url: string;
	headers: Record<string, string>;
	payloadSha256: string;
}

const sha256Hex = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data, "utf8").digest();

/** RFC 3986's unreserved characters kept, every other byte %XX in upper case: SigV4's URI encoding. */
function uriEncode(text: string): string {
	return encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** The path as SigV4 signs it for S3: each segment decoded, then encoded once; "/" kept. */
function canonicalPath(pathname: string): string {
	return pathname === "" ? "/" : pathname.split("/").map((segment) => uriEncode(decodeURIComponent(segment))).join("/");
}

/** The query as SigV4 signs it: each name and value encoded, sorted by name, then by value. */
function canonicalQuery(search: URLSearchParams): string {
	return [...search.entries()]
		.map(([name, value]) => [uriEncode(name), uriEncode(value)] as const)
		.sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0))
		.map(([name, value]) => `${name}=${value}`)
		.join("&");
}

/** 20150830T123600Z: the request's time as x-amz-date carries it. */
const amzDate = (now: Date) => now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

/**
 * The headers a request sends, signed (AWS Signature Version 4, header form): the given ones, x-amz-date, the session
 * token as x-amz-security-token where the key has one (signed, as S3 takes it), and Authorization. host is signed from
 * the URL and left for fetch to send. Pure: the same request, key and time give the same headers.
 */
export function signV4(request: SigV4Request, key: SigV4Key, now: Date): Record<string, string> {
	const url = new URL(request.url);
	const date = amzDate(now);
	const day = date.slice(0, 8);
	const sent: Record<string, string> = { ...request.headers, "x-amz-date": date, ...(key.sessionToken === undefined ? {} : { "x-amz-security-token": key.sessionToken }) };
	const signed = new Map<string, string>([["host", url.host]]);
	for (const [name, value] of Object.entries(sent)) signed.set(name.toLowerCase(), value.trim().replace(/\s+/g, " "));
	const names = [...signed.keys()].sort();
	const canonical = [request.method.toUpperCase(), canonicalPath(url.pathname), canonicalQuery(url.searchParams), ...names.map((name) => `${name}:${signed.get(name)}`), "", names.join(";"), request.payloadSha256].join("\n");
	const scope = `${day}/${key.region}/${key.service}/aws4_request`;
	const toSign = ["AWS4-HMAC-SHA256", date, scope, sha256Hex(canonical)].join("\n");
	const signing = hmac(hmac(hmac(hmac(`AWS4${key.secret}`, day), key.region), key.service), "aws4_request");
	const signature = createHmac("sha256", signing).update(toSign, "utf8").digest("hex");
	return { ...sent, authorization: `AWS4-HMAC-SHA256 Credential=${key.accessKey}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}` };
}

/** Where a put goes, with what, and the keys that sign it. */
export interface S3Put {
	/** The storage's root, https alone: the keys are never sent in the clear. */
	endpoint: string;
	bucket: string;
	/** The object's key: segments of letters, digits, ".", "_" and "-", joined by "/". */
	key: string;
	region: string;
	accessKey: string;
	secret: string;
	sessionToken?: string;
	body: Uint8Array;
	fetch: typeof fetch;
	timeoutMs: number;
	signal?: AbortSignal;
	now?: () => Date;
}

/**
 * The body put at bucket/key, path-style (`<endpoint>/<bucket>/<key>`), signed with x-amz-content-sha256 the body's
 * sha256, within timeoutMs. Answers once the storage took it (2xx); a refusal throws a HostError (vendor, or denied on
 * 403) in words that hold the status and the S3 error code alone.
 */
export async function s3Put(put: S3Put): Promise<void> {
	let root: URL;
	try {
		root = new URL(put.endpoint);
	} catch {
		throw new HostError("vendor", "the object storage's address is not a URL");
	}
	if (root.protocol !== "https:") throw new HostError("vendor", `the object storage's address is ${root.protocol.replace(/:$/, "")}, not https, so nothing is sent to it`);
	if (!/^[a-z0-9][a-z0-9.-]*$/.test(put.bucket)) throw new HostError("vendor", "the object storage's bucket name is not one S3 takes");
	if (!/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(put.key)) throw new HostError("vendor", "the object's key holds more than letters, digits, '.', '_', '-' and '/'");
	const url = `${root.origin}${root.pathname.replace(/\/+$/, "")}/${put.bucket}/${put.key}`;
	const payloadSha256 = sha256Hex(put.body);
	const headers = signV4({ method: "PUT", url, headers: { "x-amz-content-sha256": payloadSha256 }, payloadSha256 }, { accessKey: put.accessKey, secret: put.secret, region: put.region, service: "s3", ...(put.sessionToken === undefined ? {} : { sessionToken: put.sessionToken }) }, (put.now ?? (() => new Date()))());
	const signal = put.signal ? AbortSignal.any([put.signal, AbortSignal.timeout(put.timeoutMs)]) : AbortSignal.timeout(put.timeoutMs);
	let answer: Response;
	try {
		answer = await put.fetch(url, { method: "PUT", headers, body: new Uint8Array(put.body), signal, redirect: "error" });
	} catch (error) {
		const name = (error as { name?: unknown } | null)?.name;
		if (name === "TimeoutError") throw new HostError("timeout", `the put of ${put.key} to object storage did not answer within ${Math.ceil(put.timeoutMs / 1000)} s`);
		if (name === "AbortError") throw new HostError("aborted", `the put of ${put.key} to object storage was aborted`);
		throw new HostError("vendor", `the put of ${put.key} to object storage reached no answer`);
	}
	if (answer.ok) {
		await answer.body?.cancel().catch(() => {});
		return;
	}
	// The S3 error code alone (an XML element of letters): the rest of the body may echo what was signed.
	const text = await answer.text().catch(() => "");
	const code = /<Code>([A-Za-z]{1,64})<\/Code>/.exec(text)?.[1];
	throw new HostError(answer.status === 403 ? "denied" : "vendor", `the put of ${put.key} to object storage was refused: ${answer.status}${code === undefined ? "" : ` ${code}`}`);
}
