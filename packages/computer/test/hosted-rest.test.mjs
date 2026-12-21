// The shared REST client (src/hosted/rest.ts): status table, retry rules, accept, redirect refusal, cursor pages. No
// vendor; the network is two loopback servers, for a redirect real fetch refuses.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { allPages, httpCode, httpsBase, keyBase, rateResetMs, rest } from "../dist/hosted/rest.js";

const answers = (...replies) => {
	const calls = [];
	const fetch = async (url, init) => {
		calls.push({ url: String(url), init });
		const next = replies[Math.min(calls.length - 1, replies.length - 1)];
		if (next instanceof Error) throw next;
		return new Response(next.body ?? "", { status: next.status });
	};
	return { fetch, calls };
};
const client = (fetch, extra = {}) => {
	const pauses = [];
	return { pauses, api: rest({ base: "https://api.example.test//", headers: () => ({ Authorization: "Bearer k" }), vendor: "acme", fetch, timeoutMs: 1000, retry: { attempts: 3, baseMs: 2, pause: async (ms) => void pauses.push(ms) }, ...extra }) };
};

test("httpsBase takes an https URL with its trailing slashes stripped, and refuses every other scheme, loopback http included, and a bad URL", () => {
	for (const [url, base] of [
		["https://api.example.test", "https://api.example.test"],
		["https://api.example.test/v1/", "https://api.example.test/v1"],
		["https://api.example.test/v1///", "https://api.example.test/v1"],
	]) assert.equal(httpsBase(url, "the API URL"), base, url);
	for (const url of ["http://api.example.test", "http://127.0.0.1:8080", "http://[::1]:8080", "http://localhost:8080", "ws://api.example.test", "wss://api.example.test"]) {
		assert.throws(() => httpsBase(url, "the API URL"), /^Error: the API URL must be https/, url);
	}
	// A bad URL is refused in words that echo nothing of it: it may carry a key in its query.
	assert.throws(() => httpsBase("not a url?key=fake-test-key", "the API URL"), (error) => error.message === "the API URL is not a URL");
	// An http URL's words give its scheme, not the rest of it.
	assert.throws(() => httpsBase("http://api.example.test/?key=fake-test-key", "the API URL"), (error) => !error.message.includes("fake-test-key"));
});

test("httpsBase refuses a user or password, a query and a fragment, for every provider, in words that give the origin alone", () => {
	for (const [url, words] of [
		["https://agentrun@orgo.example/api", "the API URL takes no user or password, since the key goes to it: https://orgo.example"],
		["https://api.agent37.com/v1?x=1", "the API URL takes no query or fragment: https://api.agent37.com"],
		["https://cloud.morph.so/api?key=fake-test-key", "the API URL takes no query or fragment: https://cloud.morph.so"],
		["https://cloud.morph.so/api#fake-test-key", "the API URL takes no query or fragment: https://cloud.morph.so"],
	]) assert.throws(() => httpsBase(url, "the API URL"), (error) => error.message === words, url);
	// An empty query or fragment is none: the base is the origin and path.
	assert.equal(httpsBase("https://api.example.test/v1/?#", "the API URL"), "https://api.example.test/v1");
});

test("httpsBase returns the normalized URL: a lower-case scheme and host, a default port dropped, so a case-sensitive reader of the scheme sees https; the path keeps its case", () => {
	assert.equal(httpsBase("HTTPS://API.EXAMPLE.TEST:443/", "the API URL"), "https://api.example.test");
	assert.equal(httpsBase("HTTPS://Api.Example.test:8443/v1/", "the API URL"), "https://api.example.test:8443/v1");
	// Only the scheme and host are case-blind: a path is the server's to read, so its case stays.
	assert.equal(httpsBase("HTTPS://Api.Example.test/V1/Tenant/", "the API URL"), "https://api.example.test/V1/Tenant");
});

test("keyBase is httpsBase's rule over the schemes given: wss alongside https, ws refused, and the in-the-clear words only where every scheme is encrypted", () => {
	const socket = ["https:", "wss:"];
	assert.equal(keyBase("WSS://Connect.Example.test/ws/", "the connect URL", socket), "wss://connect.example.test/ws");
	assert.equal(keyBase("https://connect.example.test", "the connect URL", socket), "https://connect.example.test");
	for (const [url, scheme] of [["ws://connect.example.test", "ws:"], ["http://connect.example.test", "http:"]]) {
		assert.throws(() => keyBase(url, "the connect URL", socket), (error) => error.message === `the connect URL must be https or wss, so the key never crosses in the clear: ${scheme}`, url);
	}
	// Where a scheme in the clear is allowed (a collector's http), the words drop the clause they would contradict.
	const collector = ["http:", "https:"];
	assert.equal(keyBase("http://localhost:4318/", "the endpoint", collector), "http://localhost:4318");
	assert.throws(() => keyBase("wss://collector.example.test", "the endpoint", collector), (error) => error.message === "the endpoint must be http or https: wss:");
	// The rest of the rule is httpsBase's, in its words.
	assert.throws(() => keyBase("wss://agent@connect.example.test", "the connect URL", socket), (error) => error.message === "the connect URL takes no user or password, since the key goes to it: wss://connect.example.test");
	assert.throws(() => keyBase("wss://connect.example.test/?signingKey=fake-test-key", "the connect URL", socket), (error) => error.message === "the connect URL takes no query or fragment: wss://connect.example.test");
});

test("httpCode maps a status to one code", () => {
	const table = { 401: "denied", 403: "denied", 404: "not_found", 410: "not_found", 408: "timeout", 402: "limit", 429: "limit", 507: "limit", 400: "invalid", 409: "invalid", 422: "invalid", 500: "vendor", 502: "vendor" };
	for (const [status, code] of Object.entries(table)) assert.equal(httpCode(Number(status)), code, status);
	assert.equal(httpCode(409, true), "exists", "a 409 on a call that carries the machine's name");
});

test("a 409 on a named call (a create by the machine's name) is exists; on any other call it stays invalid", async () => {
	const conflict = () => answers({ status: 409, body: '{"error":"name taken"}' }).fetch;
	const named = await client(conflict()).api.call("POST", "https://api.example.test/machines", { json: { name: "computer-0123456789ab" }, named: true });
	assert.deepEqual(named, { ok: false, error: { code: "exists", message: 'POST /machines: 409 {"error":"name taken"}', status: 409 } });
	const unnamed = await client(conflict()).api.call("PATCH", "https://api.example.test/machines/m1", { json: { ttl: 60 } });
	assert.equal(unnamed.error.code, "invalid");
});

test("a call carries the header, a JSON Content-Type, and never follows a redirect; a failure names method, path and status, not the key", async () => {
	const { fetch, calls } = answers({ status: 200, body: '{"a":1}' });
	const { api } = client(fetch);
	const got = await api.json("POST", api.url("/x"), { json: { b: 2 } });
	assert.deepEqual(got, { ok: true, value: { a: 1 } });
	assert.equal(calls[0].url, "https://api.example.test/x");
	assert.equal(calls[0].init.redirect, "error");
	assert.deepEqual(calls[0].init.headers, { Authorization: "Bearer k", "Content-Type": "application/json" });
	const bad = answers({ status: 404, body: "no   such\nthing" });
	const failed = await client(bad.fetch).api.call("GET", "https://api.example.test/y?secret=1");
	assert.deepEqual(failed, { ok: false, error: { code: "not_found", message: "GET /y: 404 no such thing", status: 404 } });
	const redirect = await client(answers(new TypeError("fetch failed", { cause: new Error("unexpected redirect") })).fetch).api.call("GET", "https://api.example.test/z");
	assert.equal(redirect.error.code, "vendor");
	assert.match(redirect.error.message, /redirect, which is never followed/);
	// A refused redirect is marked on the error, by the client, not by its words; no answer at all is not one.
	assert.equal(redirect.error.redirect, true);
	const lost = await client(answers(new TypeError("fetch failed", { cause: new Error("connection reset") })).fetch).api.call("GET", "https://api.example.test/z");
	assert.equal(lost.error.code, "vendor");
	assert.equal(lost.error.redirect, undefined);
});

test("a real fetch answered 303 is refused unfollowed and marked: the key never reaches the Location", async (t) => {
	const reached = [];
	const elsewhere = createServer((request, response) => {
		// Another process may probe a new loopback port: only the Location's path, or a call with a key, counts.
		if (request.url === "/sessions/sess_x" || request.headers.authorization !== undefined) reached.push(`${request.method} ${request.url}`);
		response.end("{}");
	});
	const api = createServer((request, response) => {
		response.writeHead(303, { location: `http://127.0.0.1:${elsewhere.address().port}/sessions/sess_x` });
		response.end();
	});
	for (const server of [elsewhere, api]) {
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		t.after(() => (server.closeAllConnections(), server.close()));
	}
	const real = rest({ base: `http://127.0.0.1:${api.address().port}`, headers: () => ({ Authorization: "Bearer k" }), vendor: "acme", timeoutMs: 5000 });
	const got = await real.call("POST", real.url("/sessions"), { json: { a: 1 }, accept: () => true });
	assert.deepEqual(got, { ok: false, error: { code: "vendor", vendor: "acme", message: "POST /sessions: the API answered with a redirect, which is never followed: it would carry the key", redirect: true } });
	assert.deepEqual(reached, [], "nothing reached the Location, so neither did the key");
});

test("an answer that is not a 2xx keeps its status when its words break off; a 2xx whose body breaks is no answer", async () => {
	const broken = (status) => async () => new Response(new ReadableStream({ start: (controller) => controller.error(new Error("socket hang up")) }), { status });
	assert.deepEqual(await client(broken(401)).api.call("GET", "https://api.example.test/a"), { ok: false, error: { code: "denied", message: "GET /a: 401 ", status: 401 } });
	assert.deepEqual(await client(broken(404)).api.call("GET", "https://api.example.test/a", { accept: () => true }), { ok: true, value: { status: 404, bytes: new Uint8Array() } });
	assert.deepEqual(await client(broken(200)).api.call("GET", "https://api.example.test/a"), { ok: false, error: { code: "vendor", vendor: "acme", message: "GET /a: socket hang up" } });
});

test("retry: true sends again on 429, 5xx and no answer with doubling pauses, up to the attempts; no retry flag sends once", async () => {
	const { fetch, calls } = answers({ status: 503 }, new Error("reset"), { status: 200, body: "{}" });
	const { api, pauses } = client(fetch);
	assert.equal((await api.call("GET", api.url("/r"), { retry: true })).ok, true);
	assert.equal(calls.length, 3);
	assert.deepEqual(pauses, [2, 4]);
	const once = answers({ status: 503 }, { status: 200 });
	assert.equal((await client(once.fetch).api.call("GET", "https://api.example.test/r")).ok, false);
	assert.equal(once.calls.length, 1);
	const four = answers({ status: 500 });
	assert.equal((await client(four.fetch).api.call("GET", "https://api.example.test/r", { retry: true })).ok, false);
	assert.equal(four.calls.length, 3);
});

test("a 429 or 503 Retry-After longer than the backoff is waited out, in seconds or as an HTTP date, within the call's bound", async () => {
	const after = (status, value) => async () => new Response("", { status, headers: { "Retry-After": value } });
	const replies = (...each) => {
		let n = 0;
		const calls = [];
		return { calls, fetch: async (url, init) => (calls.push(String(url)), each[Math.min(n++, each.length - 1)](url, init)) };
	};
	const ok200 = async () => new Response("{}", { status: 200 });
	// Seconds: the vendor asks for 3 s, the backoff would send again after 2 ms.
	const seconds = replies(after(429, "3"), ok200);
	const one = client(seconds.fetch, { timeoutMs: 60_000 });
	assert.equal((await one.api.call("GET", "https://api.example.test/r", { retry: true })).ok, true);
	assert.deepEqual(one.pauses, [3000]);
	// An HTTP date 5 s ahead, read on a clock held at a whole second (an HTTP date has no milliseconds): exactly 5 s.
	const now = Date.now;
	const frozen = Date.UTC(2026, 10, 28, 12, 0, 0);
	Date.now = () => frozen;
	try {
		const dated = replies(after(503, new Date(frozen + 5_000).toUTCString()), ok200);
		const two = client(dated.fetch, { timeoutMs: 60_000 });
		assert.equal((await two.api.call("GET", "https://api.example.test/r", { retry: true })).ok, true);
		assert.deepEqual(two.pauses, [5000]);
	} finally {
		Date.now = now;
	}
	// A retry rule of the vendor's own honours it too.
	const own = replies(after(503, "2"), ok200);
	const three = client(own.fetch, { timeoutMs: 60_000 });
	assert.equal((await three.api.call("POST", "https://api.example.test/w", { retry: (status) => status === 503 })).ok, true);
	assert.deepEqual(three.pauses, [2000]);
	// Shorter than the backoff, a date in the past, or words that are neither: the backoff.
	for (const value of ["0", new Date(Date.now() - 60_000).toUTCString(), "soon"]) {
		const short = replies(after(429, value), ok200);
		const four = client(short.fetch, { timeoutMs: 60_000 });
		assert.equal((await four.api.call("GET", "https://api.example.test/r", { retry: true })).ok, true, value);
		assert.deepEqual(four.pauses, [2], value);
	}
	// Longer than the call's bound: no early send, the failure now, with the wait it was asked for.
	const long = replies(after(429, "120"), ok200);
	const five = client(long.fetch, { timeoutMs: 60_000 });
	const refused = await five.api.call("GET", "https://api.example.test/r", { retry: true });
	assert.equal(long.calls.length, 1);
	assert.deepEqual(five.pauses, []);
	assert.equal(refused.ok, false);
	assert.equal(refused.error.code, "limit");
	assert.match(refused.error.message, /^GET \/r: 429 .*Retry-After 120 s.*bound of 60 s/);
});

test("retry as a function resends only the answers it names, never no answer", async () => {
	const own = (status) => status === 500;
	const first = answers({ status: 500 }, { status: 200 });
	assert.equal((await client(first.fetch).api.call("POST", "https://api.example.test/w", { retry: own })).ok, true);
	assert.equal(first.calls.length, 2);
	const silent = answers(new Error("reset"), { status: 200 });
	assert.equal((await client(silent.fetch).api.call("POST", "https://api.example.test/w", { retry: own })).ok, false);
	assert.equal(silent.calls.length, 1);
	const refused = answers({ status: 502 }, { status: 200 });
	assert.equal((await client(refused.fetch).api.call("POST", "https://api.example.test/w", { retry: own })).ok, false);
	assert.equal(refused.calls.length, 1);
});

test("accept makes a status a value, and explain gives the vendor's code and words", async () => {
	const { fetch } = answers({ status: 404, body: "x" });
	const { api } = client(fetch);
	assert.deepEqual(await api.call("GET", "https://api.example.test/a", { accept: (s) => s === 404 }), { ok: true, value: { status: 404, bytes: new TextEncoder().encode("x") } });
	const own = client(answers({ status: 400, body: "quota hit" }).fetch, { explain: ({ text, what }) => (/quota/.test(text) ? { code: "limit", message: `${what} over quota` } : {}) });
	assert.deepEqual((await own.api.call("GET", "https://api.example.test/a")).error, { code: "limit", message: "GET /a over quota", status: 400 });
});

test("an aborted signal and a timeout are told apart", async () => {
	const aborted = new AbortController();
	aborted.abort();
	assert.equal((await client(answers({ status: 200 }).fetch).api.call("GET", "https://api.example.test/a", {}, aborted.signal)).error.code, "aborted");
	const slow = (url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))));
	const timed = await client(slow).api.call("GET", "https://api.example.test/a", { timeoutMs: 5 });
	assert.equal(timed.error.code, "timeout");
});

test("the timeout option is the bound: a signal the caller fires, asked for each call with its ms", async () => {
	const made = [];
	const timeout = (ms) => {
		const controller = new AbortController();
		made.push({ ms, fire: () => controller.abort() });
		return controller.signal;
	};
	let started;
	const asked = new Promise((resolve) => (started = resolve));
	const slow = (url, init) => new Promise((_, reject) => (started(), init.signal.addEventListener("abort", () => reject(new Error("aborted")))));
	const { api } = client(slow, { timeout });
	const pending = api.call("GET", "https://api.example.test/a", { timeoutMs: 7000 });
	await asked;
	assert.deepEqual(made.map((one) => one.ms), [7000]);
	made[0].fire();
	assert.deepEqual((await pending).error, { code: "timeout", message: "GET /a did not answer within 7 s" });
	const quick = client(answers({ status: 200, body: "{}" }).fetch, { timeout });
	assert.deepEqual(await quick.api.json("GET", "https://api.example.test/b"), { ok: true, value: {} });
	assert.equal(made[1].ms, 1000, "the client's own timeoutMs when the call gives none");
	// The words round to a tenth of a second: a readiness read is bounded by what its wait has left, in odd ms.
	const cut = client(async () => assert.fail("no answer"), { timeout: () => AbortSignal.abort() });
	assert.deepEqual((await cut.api.call("GET", "https://api.example.test/c", { timeoutMs: 5437 })).error, { code: "timeout", message: "GET /c did not answer within 5.4 s" });
});

test("maxBytes holds an accepted body to its cap: one past it by Content-Length or as it comes fails limit, is cancelled, and is never sent again; one within it, and every call without it, comes whole", async () => {
	const cap = 1024;
	let pulled = 0;
	let cancelled = false;
	const endless = () =>
		new ReadableStream({
			pull(controller) {
				pulled += 256;
				controller.enqueue(new Uint8Array(256));
			},
			cancel() {
				cancelled = true;
			},
		});
	const calls = [];
	const { api } = client(async (url) => {
		calls.push(String(url));
		if (url.endsWith("/endless")) return new Response(endless());
		if (url.endsWith("/declared")) return new Response(new Uint8Array(cap + 1), { headers: { "content-length": String(cap + 1) } });
		return new Response(new Uint8Array(cap));
	});
	const flowing = await api.call("GET", api.url("/endless"), { retry: true, maxBytes: cap });
	assert.equal(flowing.ok, false);
	assert.equal(flowing.error.code, "limit");
	assert.equal(flowing.error.message, "GET /endless: the answer is past 1024 bytes");
	assert.ok(pulled <= cap + 4 * 256, `pulled ${pulled} bytes of an endless body`);
	assert.equal(cancelled, true, "the body is cancelled at the cap");
	const declared = await api.call("GET", api.url("/declared"), { retry: true, maxBytes: cap });
	assert.equal(declared.error?.code, "limit", "a Content-Length past the cap is refused unread");
	assert.deepEqual(calls.map((url) => new URL(url).pathname), ["/endless", "/declared"], "neither is sent again, though retry is on");
	const fits = await api.call("GET", api.url("/fits"), { maxBytes: cap });
	assert.equal(fits.value?.bytes.length, cap, "a body of the cap's size comes whole");
	const unbounded = await api.call("GET", api.url("/fits"));
	assert.equal(unbounded.value?.bytes.length, cap, "no maxBytes, no cap");
});

test("allPages reads every page, refuses a repeated cursor, and refuses a listing past max", async () => {
	const pages = { undefined: { items: [1], next: "b" }, b: { items: [2], next: "c" }, c: { items: [3] } };
	const all = await allPages(async (cursor) => ({ ok: true, value: pages[cursor] }), 5, { vendor: "acme", what: "GET /things" });
	assert.deepEqual(all, { ok: true, value: [1, 2, 3] });
	const loop = await allPages(async () => ({ ok: true, value: { items: [1], next: "same" } }), 5, { vendor: "acme", what: "GET /things" });
	assert.deepEqual(loop.error, { code: "vendor", vendor: "acme", message: "GET /things's cursor same came back twice" });
	let n = 0;
	const long = await allPages(async (cursor) => ({ ok: true, value: { items: [1], next: `${cursor ?? ""}x` } }), 3, { vendor: "acme", what: "list" });
	assert.equal(long.error.message, "list ran past 3 pages");
	const cut = await allPages(async () => (n++ === 0 ? { ok: true, value: { items: [1], next: "x" } } : { ok: false, error: { code: "timeout", message: "slow" } }), 5, { vendor: "acme", what: "list" });
	assert.equal(cut.error.message, "slow");
});

// A caller reads whether the vendor's own server answered (a 500) or a gateway did for it (a 502) from this field, never
// from the words, which a vendor's body or a gateway can fill with any status.
test("a failure that is the vendor's answer carries its HTTP status; one with no answer (a socket, a bound) carries none", async () => {
	const answered = await client(answers({ status: 500, body: '{"message":"upstream answered 502"}' }).fetch).api.call("POST", "https://api.example.test/sandbox");
	assert.deepEqual(answered.error, { code: "vendor", vendor: "acme", message: 'POST /sandbox: 500 {"message":"upstream answered 502"}', status: 500 });
	const gateway = await client(answers({ status: 502, body: "upstream answered 500" }).fetch).api.call("POST", "https://api.example.test/sandbox");
	assert.equal(gateway.error.status, 502);
	const dropped = await client(answers(new TypeError("socket hang up")).fetch).api.call("POST", "https://api.example.test/sandbox");
	assert.equal(Object.hasOwn(dropped.error, "status"), false, JSON.stringify(dropped.error));
});

test("a rate window (retry.limited): a 429 is sent again past the attempts, each pause its reset or Retry-After with jitter, until the pauses would pass the call's bound; other answers keep the attempts", async () => {
	const limited = (headers = {}) => async () => new Response("", { status: 429, headers });
	const sequence = (...replies) => {
		const calls = [];
		return { calls, fetch: async (url) => (calls.push(String(url)), replies[Math.min(calls.length - 1, replies.length - 1)]()) };
	};
	const ok200 = async () => new Response("{}", { status: 200 });
	const paced = (fetch, limitedOptions = { resetMs: rateResetMs, jitter: () => 0 }, timeoutMs = 60_000) => {
		const pauses = [];
		return { pauses, api: rest({ base: "https://api.example.test", headers: () => ({}), vendor: "acme", fetch, timeoutMs, retry: { attempts: 3, baseMs: 2, pause: async (ms) => void pauses.push(ms), limited: limitedOptions }, explain: ({ status }) => ({ ...(status === 429 ? { rateLimited: true } : {}) }) }) };
	};
	// Five 429s, then an answer: past the three attempts, each pause the window's reset.
	const five = sequence(...Array.from({ length: 5 }, () => limited({ "x-ratelimit-reset": "4" })), ok200);
	const one = paced(five.fetch);
	assert.equal((await one.api.call("GET", "https://api.example.test/r", { retry: true })).ok, true);
	assert.deepEqual(one.pauses, [4_000, 4_000, 4_000, 4_000, 4_000]);
	// Retry-After longer than the reset wins; jitter is added, the pause never past what is left of the bound.
	const after = paced(sequence(limited({ "x-ratelimit-reset": "1", "retry-after": "3" }), ok200).fetch, { resetMs: rateResetMs, jitter: (ms) => ms / 10 });
	await after.api.call("GET", "https://api.example.test/r", { retry: true });
	assert.deepEqual(after.pauses, [3_300]);
	// Past the bound: the 429 as it was answered, rateLimited, its words naming the waits.
	const storm = paced(sequence(limited({ "x-ratelimit-reset": "25" })).fetch);
	const failed = await storm.api.call("GET", "https://api.example.test/r", { retry: true });
	assert.deepEqual([failed.ok, failed.error.code, failed.error.status, failed.error.rateLimited], [false, "limit", 429, true]);
	assert.match(failed.error.message, /still refused after 3 tries and 50 s of waits for its rate limit, the next wait \(25 s\) past the call's bound of 60 s/);
	assert.deepEqual(storm.pauses, [25_000, 25_000]);
	// A call not retried is sent once, 429 or not; a 5xx keeps the three attempts.
	const single = paced(sequence(limited({ "x-ratelimit-reset": "1" })).fetch);
	assert.equal((await single.api.call("POST", "https://api.example.test/w")).ok, false);
	assert.deepEqual(single.pauses, []);
	const down = sequence(async () => new Response("", { status: 503 }));
	const fives = paced(down.fetch);
	assert.equal((await fives.api.call("GET", "https://api.example.test/r", { retry: true })).ok, false);
	assert.equal(down.calls.length, 3);
	// No rate window: a 429 keeps the attempts, as before.
	const plain = sequence(limited());
	const { api } = client(plain.fetch);
	assert.equal((await api.call("GET", "https://api.example.test/r", { retry: true })).ok, false);
	assert.equal(plain.calls.length, 3);
});

test("rateResetMs reads seconds until the reset, or a Unix time in seconds, and nothing else", () => {
	const of = (value) => rateResetMs(new Headers(value === undefined ? {} : { "x-ratelimit-reset": value }));
	assert.equal(of("24"), 24_000);
	assert.equal(of("1.5"), 1_500);
	assert.equal(of(undefined), undefined);
	assert.equal(of("soon"), undefined);
	const at = of(String(Math.floor(Date.now() / 1000) + 10));
	assert.ok(at > 8_000 && at <= 10_000, String(at));
	assert.equal(of(String(Math.floor(Date.now() / 1000) - 10)), 0);
});

test("a rate window's tries share the call's one bound: the time an answer takes counts, and a try after a pause gets only what is left", async () => {
	// Each 429 takes 150 ms to come; the window resets in 100 ms; the call's bound is 380 ms. By pauses alone the call
	// would try four times; with the answers' time counted, it stops after the second: 300 ms spent and a 100 ms pause
	// reach the bound, where 150 ms and a pause did not. The answers' time is the test's own clock (Date.now, advanced
	// by each answer), so where the call stops never rests on how long a timer took to fire.
	const calls = [];
	const realNow = Date.now;
	let now = realNow();
	const slow = async (url, init) => {
		calls.push(init.signal);
		now += 150;
		return new Response("", { status: 429, headers: { "x-ratelimit-reset": "0.1" } });
	};
	const pauses = [];
	const api = rest({ base: "https://api.example.test", headers: () => ({}), vendor: "acme", fetch: slow, timeoutMs: 380, retry: { attempts: 3, baseMs: 2, pause: async (ms) => void pauses.push(ms), limited: { resetMs: rateResetMs, jitter: () => 0 } } });
	Date.now = () => now;
	let failed;
	try {
		failed = await api.call("GET", "https://api.example.test/r", { retry: true });
	} finally {
		Date.now = realNow;
	}
	assert.deepEqual([failed.ok, failed.error.status], [false, 429]);
	assert.equal(calls.length, 2, String(pauses));
	assert.deepEqual(pauses, [100]);
	// A try that hangs after a pause is cut at what is left of the bound, not given the whole bound again: the 200 ms
	// pause (on the test's clock) leaves 400 ms of the 600 ms bound, and the second try's timer is set to that.
	let tries = 0;
	const hangs = async (url, init) => {
		if (++tries === 1) return new Response("", { status: 429, headers: { "x-ratelimit-reset": "0.2" } });
		// It hangs until its timer cuts it: that long passes on the test's clock too.
		await new Promise((done, fail) =>
			init.signal.addEventListener(
				"abort",
				() => {
					now += timers.at(-1);
					fail(init.signal.reason);
				},
				{ once: true },
			),
		);
	};
	const timers = [];
	const realTimeout = globalThis.setTimeout;
	const real = rest({ base: "https://api.example.test", headers: () => ({}), vendor: "acme", fetch: hangs, timeoutMs: 600, retry: { attempts: 3, baseMs: 2, pause: async (ms) => void (now += ms), limited: { resetMs: rateResetMs, jitter: () => 0 } } });
	now = realNow();
	Date.now = () => now;
	globalThis.setTimeout = (run, ms, ...rest) => (timers.push(ms), realTimeout(run, ms, ...rest));
	let cut;
	try {
		cut = await real.call("GET", "https://api.example.test/r", { retry: true });
	} finally {
		Date.now = realNow;
		globalThis.setTimeout = realTimeout;
	}
	assert.equal(cut.ok, false);
	assert.deepEqual(timers, [600, 400], "the try after the pause gets what is left of the bound, not a second full bound");
});
