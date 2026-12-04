// AWS Signature Version 4 (src/hosted/s3-put.ts) against AWS's published test vectors, and the one put the Daytona bake
// makes with it. The vectors are AWS's aws-sig-v4-test-suite, as botocore carries it
// (tests/unit/auth/aws4_testsuite/: get-vanilla, get-vanilla-query-order-key-case, post-x-www-form-urlencoded and
// post-sts-token/post-sts-header-before), each request and its expected Authorization copied whole; their key is the
// suite's own example key. The put goes to an injected fetch alone: nothing reaches the network.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { s3Put, signV4 } from "../dist/hosted/s3-put.js";

const SUITE_KEY = { accessKey: "AKIDEXAMPLE", secret: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", region: "us-east-1", service: "service" };
const SUITE_TIME = new Date("2015-08-30T12:36:00Z");
const SUITE_TOKEN =
	"AQoDYXdzEPT//////////wEXAMPLEtc764bNrC9SAPBSM22wDOk4x4HIZ8j4FZTwdQWLWsKWHGBuFqwAeMicRXmxfpSPfIeoIYRqTflfKD8YUuwthAx7mSEI/qkPpKPi/kMcGdQrmGdeehM4IC1NtBmUpp2wUE8phUZampKsburEDy0KPkyQDYwT7WZ0wq5VSXDvp75YU9HFvlRd8Tx6q6fE8YQcHNVXAkiY9q6d+xo0rKwT38xVqr7ZD0u0iPPkUL64lIZbqBAz+scqKmlzm8FDrypNC9Yjc8fPOLn9FX9KSYvKTr4rvx3iSIlTJabIQwj2ICCR/oLxBA==";
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

/** Each vector: its request (method, URL, headers past Host and X-Amz-Date, body, token) and the suite's .authz. */
const VECTORS = [
	{
		name: "get-vanilla",
		method: "GET",
		url: "https://example.amazonaws.com/",
		headers: {},
		body: "",
		authz: "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31",
	},
	{
		name: "get-vanilla-query-order-key-case",
		method: "GET",
		url: "https://example.amazonaws.com/?Param2=value2&Param1=value1",
		headers: {},
		body: "",
		authz: "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500",
	},
	{
		name: "post-x-www-form-urlencoded",
		method: "POST",
		url: "https://example.amazonaws.com/",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: "Param1=value1",
		authz: "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=ff11897932ad3f4e8b18135d722051e5ac45fc38421b1da7b9d196a0fe09473a",
	},
	{
		name: "post-sts-header-before",
		method: "POST",
		url: "https://example.amazonaws.com/",
		headers: {},
		body: "",
		token: SUITE_TOKEN,
		authz: "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date;x-amz-security-token, Signature=85d96828115b5dc0cfc3bd16ad9e210dd772bbebba041836c64533a82be05ead",
	},
];

for (const vector of VECTORS) {
	test(`SigV4 signs AWS's ${vector.name} vector to its published Authorization`, () => {
		const signed = signV4({ method: vector.method, url: vector.url, headers: vector.headers, payloadSha256: sha256(vector.body) }, { ...SUITE_KEY, ...(vector.token ? { sessionToken: vector.token } : {}) }, SUITE_TIME);
		assert.equal(signed.authorization, vector.authz);
		assert.equal(signed["x-amz-date"], "20150830T123600Z");
		if (vector.token) assert.equal(signed["x-amz-security-token"], vector.token, "the token is sent as the header it was signed as");
		else assert.equal(signed["x-amz-security-token"], undefined);
	});
}

test("SigV4: one byte of the body, the time, the region or the secret changed is another signature", () => {
	const base = { method: "PUT", url: "https://storage.test/bucket/org/hash/context.tar", headers: {}, payloadSha256: sha256("a") };
	const one = signV4(base, SUITE_KEY, SUITE_TIME).authorization;
	assert.notEqual(signV4({ ...base, payloadSha256: sha256("b") }, SUITE_KEY, SUITE_TIME).authorization, one);
	assert.notEqual(signV4(base, SUITE_KEY, new Date(SUITE_TIME.getTime() + 1000)).authorization, one);
	assert.notEqual(signV4(base, { ...SUITE_KEY, region: "eu-west-1" }, SUITE_TIME).authorization, one);
	assert.notEqual(signV4(base, { ...SUITE_KEY, secret: `${SUITE_KEY.secret}x` }, SUITE_TIME).authorization, one);
	assert.doesNotMatch(one, new RegExp(SUITE_KEY.secret.replace(/[+/]/g, "\\$&")), "the secret is never in a header");
});

const PUT_KEY = { accessKey: "fake-test-key", secret: "not-a-secret/fake+storage", sessionToken: "not-a-secret-session-token" };
const BODY = new Uint8Array(Buffer.from("a stand-in for a build context's tar"));

function recordingFetch(answer = () => new Response(null, { status: 200 })) {
	const requests = [];
	const fetch = async (url, init) => {
		requests.push({ url: String(url), method: init.method, headers: { ...init.headers }, body: Buffer.from(init.body), redirect: init.redirect });
		return answer();
	};
	return { requests, fetch };
}

test("s3Put: one PUT, path-style to the bucket and key, its body whole, signed for s3 with the body's sha256 and the session token; never the vendor's key", async () => {
	const { requests, fetch } = recordingFetch();
	await s3Put({ endpoint: "https://storage.example.test", bucket: "daytona-volume-builds", key: "org-1/0123abcd/context.tar", region: "us-east-1", ...PUT_KEY, body: BODY, fetch, timeoutMs: 5_000, now: () => SUITE_TIME });
	assert.equal(requests.length, 1);
	const [put] = requests;
	assert.equal(put.method, "PUT");
	assert.equal(put.url, "https://storage.example.test/daytona-volume-builds/org-1/0123abcd/context.tar");
	assert.deepEqual(put.body, Buffer.from(BODY));
	assert.equal(put.redirect, "error", "a redirect never carries the signature elsewhere");
	assert.equal(put.headers["x-amz-content-sha256"], sha256(BODY));
	assert.equal(put.headers["x-amz-security-token"], PUT_KEY.sessionToken);
	assert.match(put.headers.authorization, /^AWS4-HMAC-SHA256 Credential=fake-test-key\/20150830\/us-east-1\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/);
	const expected = signV4({ method: "PUT", url: put.url, headers: { "x-amz-content-sha256": sha256(BODY) }, payloadSha256: sha256(BODY) }, { ...PUT_KEY, region: "us-east-1", service: "s3" }, SUITE_TIME);
	assert.equal(put.headers.authorization, expected.authorization);
	assert.equal(Object.keys(put.headers).some((name) => /bearer/i.test(put.headers[name])), false, "no bearer key");
});

test("s3Put refuses a storage address that is not https, a bucket or key it would have to encode, before any request", async () => {
	const { requests, fetch } = recordingFetch();
	const put = { endpoint: "https://storage.example.test", bucket: "builds", key: "org/hash/context.tar", region: "us-east-1", ...PUT_KEY, body: BODY, fetch, timeoutMs: 5_000 };
	await assert.rejects(s3Put({ ...put, endpoint: "http://storage.example.test" }), /not https, so nothing is sent/);
	await assert.rejects(s3Put({ ...put, bucket: "Builds/../x" }), /bucket/);
	await assert.rejects(s3Put({ ...put, key: "org/../hash?x=1" }), /key/);
	assert.equal(requests.length, 0);
});

test("s3Put: a refusal is said by its status and S3 code alone, never the body that echoes the token, the secret or the key", async () => {
	const echo = `<?xml version="1.0"?><Error><Code>SignatureDoesNotMatch</Code><Message>no</Message><AWSAccessKeyId>${PUT_KEY.accessKey}</AWSAccessKeyId><CanonicalRequest>x-amz-security-token:${PUT_KEY.sessionToken}</CanonicalRequest><Secret>${PUT_KEY.secret}</Secret></Error>`;
	const { fetch } = recordingFetch(() => new Response(echo, { status: 403 }));
	const thrown = await s3Put({ endpoint: "https://storage.example.test", bucket: "builds", key: "org/hash/context.tar", region: "us-east-1", ...PUT_KEY, body: BODY, fetch, timeoutMs: 5_000 }).then(
		() => assert.fail("a 403 must throw"),
		(error) => error,
	);
	assert.equal(thrown.code, "denied");
	assert.equal(thrown.message, "the put of org/hash/context.tar to object storage was refused: 403 SignatureDoesNotMatch");
	for (const secret of [PUT_KEY.sessionToken, PUT_KEY.secret, PUT_KEY.accessKey]) assert.equal(String(thrown.stack).includes(secret), false, "no credential in the error");
	const broke = await s3Put({ endpoint: "https://storage.example.test", bucket: "builds", key: "org/hash/context.tar", region: "us-east-1", ...PUT_KEY, body: BODY, fetch: async () => { throw new TypeError(`fetch failed ${PUT_KEY.sessionToken}`); }, timeoutMs: 5_000 }).then(
		() => assert.fail("must throw"),
		(error) => error,
	);
	assert.equal(broke.message, "the put of org/hash/context.tar to object storage reached no answer");
});
