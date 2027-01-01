// The browser tool's sessions on the computer protocol (browser-computer.ts): pi-browser's BrowserProvider over a browser
// computer the claim or the tool plane opened (a ClaimBrowser). A session is a computer labelled with the run's labels and
// custody's tag; it opens with what the provider declares in capabilities().browser, asked in spec.browser (viewport,
// stealth for a Verified session, headless, the run's saved sign-in by its pointer), and never with an extension: the
// driver is raw CDP. A refusal carries status 403 so custody ends the create at once; one session at a time saves to a
// sign-in. Over a stand-in provider: no vendor, no network.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { isPlaceholder } from "@parcha/pi-browser";

const { claimBrowserProvider, openPlaneBrowser, planeBrowser, raceReleasedSessions, releaseOlderBrowsers, resetBrowserComputerHoldings } = await import("../dist/browser-computer.js");

/** The label a session's custody tag rides on (workspace/computer-for-claim.ts). */
const TAG_LABEL = "agentrun.session";
/** The claim's run: its id and epoch, the server that made it and when that run started. */
const RUN = { runId: "run-1", epoch: 3, server: "0123456789ab", startedAt: 1_764_547_200_000 };
/** Another server on the vendor account, with a run of the same id. */
const OTHER_SERVER = "ba9876543210";
const SPEC = { tag: "ar-run-1-1", maxLifetimeS: 1800, idleTimeoutS: 180, proxies: false, verified: false, captcha: false, viewport: { width: 1288, height: 711 }, metadata: { run: "run-1", label: "run" } };
const signal = () => new AbortController().signal;

/** A browser computer provider stand-in: `features` its declared browser features (capabilities().browser); each call
 *  kept in `calls`. `made`: its list says each browser was made then. `cdp`: the CDP target its connect gives. */
function stand(features, { createFails, releaseRuns = false, downloads, made, cdp } = {}) {
  const calls = [];
  const browsers = new Map();
  return {
    calls,
    browsers,
    provider: {
      id: "stand",
      version: "0",
      capabilities: () => ({ kind: "browser", lifetime: "vendor", network: ["open"], isolation: "vm", os: "linux", daemon: "none", groups: ["cdp"], maxLifetimeMs: 6 * 3_600_000, release: ["delete"], ...(features ? { browser: features } : {}) }),
      check: () => [],
      async create(spec, context = {}) {
        calls.push({ op: "create", spec, context });
        if (createFails) return { ok: false, error: createFails };
        const id = `b${browsers.size + 1}`;
        browsers.set(id, { labels: spec.labels, running: true });
        return { ok: true, value: { id, name: id } };
      },
      async attach(ref) {
        const found = browsers.get(ref.id);
        if (!found) return { ok: false, error: { code: "not_found", message: "no such browser" } };
        return found.running ? { ok: true, value: { id: ref.id, name: ref.id, spec: {} } } : { ok: false, error: { code: "gone", message: "it ended" } };
      },
      async list(labels) {
        calls.push({ op: "list", labels });
        return { ok: true, value: [...browsers].filter(([, b]) => b.running && Object.entries(labels).every(([key, value]) => b.labels[key] === value)).map(([id, b]) => ({ ref: { id, name: id }, labels: b.labels, state: "running", network: "open", ...(made ? { createdAt: made } : {}) })) };
      },
      async network() { return { ok: true, value: "open" }; },
      async connect(ref) {
        if (!browsers.has(ref.id)) return { ok: false, error: { code: "not_found", message: "no such browser" } };
        if (!browsers.get(ref.id).running) return { ok: false, error: { code: "gone", message: "it ended" } };
        return { ok: true, value: { client: {}, hello: {}, cdp: cdp ?? { url: `ws://127.0.0.1:9/devtools/${ref.id}` }, close: async () => {} } };
      },
      async release(ref) {
        calls.push({ op: "release", id: ref.id });
        const found = browsers.get(ref.id);
        if (found && !releaseRuns) found.running = false;
        return { ok: true, value: undefined };
      },
      profiles: { create: async () => ({ ok: true, value: "made" }), remove: async () => ({ ok: true, value: undefined }) },
      ...(downloads ? { downloads } : {}),
    },
  };
}

const ALL = { timeout: "wall-clock", stealth: true, headless: true, profiles: { settleMs: 0 } };

test("a session is a computer labelled with the run's labels and custody's tag, its options in spec.browser as the provider declares them: viewport, stealth for a Verified session, headless, the sign-in by its pointer", async (t) => {
  t.after(resetBrowserComputerHoldings);
  const s = stand(ALL);
  const provider = claimBrowserProvider(planeBrowser(s.provider, RUN), { headless: true, signIn: { name: "default", pointer: "ctx-7" } });
  assert.equal(provider.name, "stand", "named for its provider, which prices its time");
  assert.equal(provider.caps.profiles, true);
  assert.equal(provider.caps.settings.verified, true, "a provider that declares stealth makes a Verified session");
  const ref = await provider.create({ ...SPEC, verified: true, profile: { name: "default", save: true } }, signal());
  const [made] = s.calls.filter((c) => c.op === "create");
  assert.equal(made.spec.image, "chromium");
  assert.equal(made.spec.network, "open");
  assert.equal(made.spec.lifetimeMs, 1_800_000, "a wall-clock vendor gets the session timeout");
  assert.deepEqual(made.spec.labels, { "agentrun.run": "run-1", "agentrun.epoch": "3", "agentrun.run.server": RUN.server, "agentrun.run.start": String(RUN.startedAt), [TAG_LABEL]: SPEC.tag }, "the run's labels with its server and its start, so a sweep finds what this server's run left and no other's, and the tag");
  assert.deepEqual(made.spec.browser, { viewport: SPEC.viewport, stealth: true, headless: true, profile: { pointer: "ctx-7", save: true } }, "no extension: the driver is raw CDP");
  assert.deepEqual(Object.keys(made.context).sort(), ["requestId", "signal"], "create's context is its request id and its signal alone: the options ride the spec");
  assert.match(made.context.requestId, /^[0-9a-f-]{36}$/, "each session opened is its own request");
  assert.deepEqual(ref, { id: "b1", tag: SPEC.tag });
  assert.deepEqual(await provider.findByTag(SPEC.tag), [ref], "found again by its tag");
  assert.equal(await provider.status(ref), "running");
  assert.deepEqual(await provider.attach(ref), { sdkCdpUrl: "ws://127.0.0.1:9/devtools/b1" }, "the driver dials the provider's CDP URL");
  await provider.release(ref);
  assert.equal(await provider.status(ref), "gone");
  assert.equal(await provider.status({ id: "nope", tag: "x" }), "gone");
  await provider.release(ref);
});

test("a plane session below stealth tells Browserbase not to solve CAPTCHAs: solveCaptchas false, sent explicitly, since Browserbase solves them when the field is left out; a Verified one asks for the solver", async (t) => {
  // The real Browserbase provider over the computer package's fake vendor: what reaches POST /v1/sessions is pinned, not
  // the spec handed to it. The plane always asks a viewport, so the session's browserSettings are always sent.
  t.after(resetBrowserComputerHoldings);
  const { BROWSERBASE_KEY, BROWSERBASE_URL, fakeBrowserbase } = await import("../../computer/test/fake-browser.mjs");
  const { BrowserbaseProvider } = await import("@parcha/agentrun-computer/browserbase");
  const fake = fakeBrowserbase();
  const vendor = new BrowserbaseProvider({ apiKey: BROWSERBASE_KEY, apiUrl: BROWSERBASE_URL, fetch: fake.fetch, sleep: async () => {} });
  const provider = claimBrowserProvider(planeBrowser(vendor, RUN));
  const plain = await provider.create(SPEC, signal());
  const [first] = fake.only("POST", "/v1/sessions").map((call) => call.body.browserSettings);
  assert.equal(Object.hasOwn(first, "solveCaptchas"), true, "the field is sent, never left to Browserbase's default");
  assert.equal(first.solveCaptchas, false);
  assert.equal(first.verified, undefined, "no stealth below a Verified session");
  await provider.release(plain);
  const verified = await provider.create({ ...SPEC, tag: "ar-run-1-2", verified: true }, signal());
  const [, second] = fake.only("POST", "/v1/sessions").map((call) => call.body.browserSettings);
  assert.deepEqual([second.solveCaptchas, second.verified], [true, true], "a Verified session asks for stealth and the solver");
  await provider.release(verified);
});

test("a session that is not Verified asks no stealth", async (t) => {
  t.after(resetBrowserComputerHoldings);
  const s = stand(ALL);
  await claimBrowserProvider(planeBrowser(s.provider, RUN)).create(SPEC, signal());
  const [made] = s.calls;
  assert.deepEqual(made.spec.browser, { viewport: SPEC.viewport });
});

test("an inactivity vendor gets custody's idle release as its lifetime; a feature it does not declare is never asked", async (t) => {
  t.after(resetBrowserComputerHoldings);
  const s = stand({ timeout: "inactivity" });
  const provider = claimBrowserProvider(planeBrowser(s.provider, RUN), { headless: true });
  await provider.create({ ...SPEC, verified: true }, signal());
  const [made] = s.calls;
  assert.equal(made.spec.lifetimeMs, 180_000);
  assert.deepEqual(made.spec.browser, { viewport: SPEC.viewport });
  assert.equal(provider.caps.settings.verified, false, "its record says the session is not Verified");
  assert.equal(provider.caps.profiles, false, "no sign-in handed, so no profile");
  assert.equal(provider.downloads, undefined, "a provider that keeps no downloads lists none");
});

test("an inactivity vendor's lifetime is never below its shortest, and with idle release off (0) it is the session timeout", async (t) => {
  t.after(resetBrowserComputerHoldings);
  const s = stand({ timeout: "inactivity", minLifetimeMs: 10_000 });
  const provider = claimBrowserProvider(planeBrowser(s.provider, RUN));
  await provider.create({ ...SPEC, idleTimeoutS: 3 }, signal());
  await provider.create({ ...SPEC, tag: "ar-run-1-2", idleTimeoutS: 0 }, signal());
  assert.deepEqual(s.calls.filter((c) => c.op === "create").map((c) => c.spec.lifetimeMs), [10_000, 1_800_000]);
});

test("a provider that keeps downloads lists and reads them through the protocol", async (t) => {
  t.after(resetBrowserComputerHoldings);
  const files = [{ name: "a.txt", sizeBytes: 2, modifiedAt: null }];
  const s = stand({ timeout: "wall-clock", downloads: { path: "downloads" } }, { downloads: { list: async () => ({ ok: true, value: files }), read: async () => ({ ok: true, value: (async function* () { yield Buffer.from("hi"); })() }) } });
  const provider = claimBrowserProvider(planeBrowser(s.provider, RUN));
  const ref = await provider.create(SPEC, signal());
  assert.deepEqual(await provider.downloads.list(ref), files);
  const chunks = [];
  for await (const chunk of await provider.downloads.read(ref, "a.txt", 10)) chunks.push(Buffer.from(chunk));
  assert.equal(Buffer.concat(chunks).toString(), "hi");
});

test("a provider's CDP headers and message limit reach the driver as the target's dial, beside a driver URL no browser answers; with neither, the target is the URL alone", async (t) => {
  t.after(resetBrowserComputerHoldings);
  const url = "wss://browser.test/cdp";
  const headers = { Authorization: "Bearer cdp-header-sentinel" };
  for (const [cdp, dial] of [
    [{ url, headers, maxMessageBytes: 4_096 }, { url, headers, maxMessageBytes: 4_096 }],
    [{ url, headers }, { url, headers }],
    [{ url, maxMessageBytes: 4_096 }, { url, maxMessageBytes: 4_096 }],
    [{ url }, undefined],
  ]) {
    const provider = claimBrowserProvider(planeBrowser(stand(ALL, { cdp }).provider, RUN));
    const target = await provider.attach(await provider.create(SPEC, signal()));
    if (dial === undefined) { assert.deepEqual(target, { sdkCdpUrl: url }); continue; }
    assert.deepEqual(Object.keys(target), ["sdkCdpUrl", "dial"]);
    assert.deepEqual(target.dial, dial);
    assert.equal(isPlaceholder(target.sdkCdpUrl), true, "what dials the driver URL past the dial finds no browser");
  }
});

test("the socket that tells the browser where downloads go is opened with the provider's CDP headers", async (t) => {
  t.after(resetBrowserComputerHoldings);
  const seen = [];
  const server = createServer();
  server.on("upgrade", (req, socket) => { seen.push(req.headers.authorization); socket.end("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n"); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const cdp = { url: `ws://127.0.0.1:${server.address().port}/cdp`, headers: { Authorization: "Bearer cdp-header-sentinel" } };
  const s = stand({ timeout: "wall-clock", downloads: { path: "downloads" } }, { cdp, downloads: { list: async () => ({ ok: true, value: [] }), read: async () => ({ ok: true, value: [] }) } });
  const provider = claimBrowserProvider(planeBrowser(s.provider, RUN));
  await provider.attach(await provider.create(SPEC, signal()));
  assert.deepEqual([...new Set(seen)], ["Bearer cdp-header-sentinel"]);
});

test("a profile the run was not handed is refused before anything is made", async (t) => {
  t.after(resetBrowserComputerHoldings);
  const s = stand(ALL);
  await assert.rejects(claimBrowserProvider(planeBrowser(s.provider, RUN)).create({ ...SPEC, profile: { name: "default", save: false } }, signal()), /no saved sign-in named "default"/);
  await assert.rejects(claimBrowserProvider(planeBrowser(s.provider, RUN), { signIn: { name: "default", pointer: "ctx-7" } }).create({ ...SPEC, profile: { name: "other", save: false } }, signal()), /no saved sign-in named "other"/);
  assert.equal(s.calls.length, 0);
});

test("a refusal carries status 403, so custody ends the create at once; the words are the provider's", async (t) => {
  t.after(resetBrowserComputerHoldings);
  const s = stand(ALL, { createFails: { code: "denied", message: "stand POST /v1/sessions answered 401" } });
  const error = await claimBrowserProvider(planeBrowser(s.provider, RUN)).create(SPEC, signal()).then(() => assert.fail("refused"), (e) => e);
  assert.equal(error.status, 403);
  assert.equal(error.message, "stand POST /v1/sessions answered 401");
});

test("one session at a time saves to a sign-in: a second saver is refused while the first runs, and opens once it has ended", async (t) => {
  t.after(resetBrowserComputerHoldings);
  const s = stand(ALL, { releaseRuns: false });
  const provider = claimBrowserProvider(planeBrowser(s.provider, RUN), { signIn: { name: "default", pointer: "ctx-7" }, sleep: async () => {} });
  const first = await provider.create({ ...SPEC, profile: { name: "default", save: true } }, signal());
  const other = { ...SPEC, tag: "ar-run-2-1", metadata: { run: "run-2", label: "run" } };
  await assert.rejects(provider.create({ ...other, profile: { name: "default", save: true } }, signal()), /one session at a time may save/);
  // One that does not save opens beside it.
  await provider.create({ ...SPEC, tag: "ar-run-1-3", profile: { name: "default", save: false } }, signal());
  s.browsers.get(first.id).running = false;
  await provider.create({ ...other, profile: { name: "default", save: true } }, signal());
});

for (const phase of ["running", "settling"]) {
  test(`a replacement can retry a timeout while the old saver is ${phase}, but another owner cannot`, async (t) => {
    t.after(resetBrowserComputerHoldings);
    const s = stand({ ...ALL, profiles: { settleMs: 500 } });
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const provider = claimBrowserProvider(planeBrowser(s.provider, RUN), {
      signIn: { name: "default", pointer: "ctx-7" },
      sleep: async (ms) => {
        if (ms === 500) return new Promise(() => {});
        now += 30_000;
        if (phase === "settling") s.browsers.get(first.id).running = false;
      },
    });
    const spec = { ...SPEC, profile: { name: "default", save: true } };
    const first = await provider.create(spec, signal());
    const next = { ...spec, tag: "ar-run-1-2" };
    await assert.rejects(provider.create({ ...next, metadata: { run: "other", label: "run" } }, signal()),
      ({ failure }) => failure.code === "refused" && failure.retryable === false && /another session is saving/.test(failure.message));
    await assert.rejects(provider.create(next, signal()),
      ({ failure }) => failure.code === "refused" && failure.retryable === true && /Try again in a moment/.test(failure.message));
  });
}

test("the same owner's replacement (a relaunch) waits for the old saver's release; it does not refuse", async (t) => {
  t.after(resetBrowserComputerHoldings);
  const s = stand(ALL, { releaseRuns: false });
  let first;
  const provider = claimBrowserProvider(planeBrowser(s.provider, RUN), { signIn: { name: "default", pointer: "ctx-7" }, sleep: async () => { s.browsers.get(first.id).running = false; } });
  first = await provider.create({ ...SPEC, profile: { name: "default", save: true } }, signal());
  const next = await provider.create({ ...SPEC, tag: "ar-run-1-2", profile: { name: "default", save: true } }, signal());
  assert.notEqual(next.id, first.id);
});

test("a create that failed may have left its browser: the saver's claim stays until no browser carries its tag", async (t) => {
  t.after(resetBrowserComputerHoldings);
  const s = stand(ALL, { createFails: { code: "unreachable", message: "stand did not answer" } });
  const provider = claimBrowserProvider(planeBrowser(s.provider, RUN), { signIn: { name: "default", pointer: "ctx-7" }, sleep: async () => {} });
  await assert.rejects(provider.create({ ...SPEC, profile: { name: "default", save: true } }, signal()), /did not answer/);
  s.browsers.set("lost", { labels: s.calls.find((call) => call.op === "create").spec.labels, running: true });
  const other = { ...SPEC, tag: "ar-run-2-1", metadata: { run: "run-2", label: "run" }, profile: { name: "default", save: true } };
  await assert.rejects(provider.create(other, signal()), /one session at a time may save/);
  s.browsers.get("lost").running = false;
  await assert.rejects(provider.create(other, signal()), /did not answer/, "it opens (and here fails at the stand's create) once nothing carries the tag");
});

test("a session its tag finds carries when the vendor's list says it was made (madeAt), which pi-browser keeps beside one it releases for another's tag; none where the list does not say", async (t) => {
  t.after(resetBrowserComputerHoldings);
  const made = new Date(Date.UTC(2026, 10, 5, 12, 0, 0));
  const provider = claimBrowserProvider(planeBrowser(stand(ALL, { made }).provider, RUN));
  const ref = await provider.create(SPEC, signal());
  assert.deepEqual(await provider.findByTag(SPEC.tag), [{ ...ref, madeAt: made.toISOString() }]);
  const plain = claimBrowserProvider(planeBrowser(stand(ALL).provider, RUN));
  const other = await plain.create(SPEC, signal());
  assert.deepEqual(await plain.findByTag(SPEC.tag), [other], "no time where the list says none");
});

test("the sessions a release by a tag ended beside its own are charged from the time pi-browser kept for each, else this process's listing's, else from no known time", () => {
  const listed = { madeAt: (id) => (id === "b2" || id === "b3" ? "2026-11-05T12:00:09.000Z" : null) };
  const swept = raceReleasedSessions({ tag: "ar-run-1-1", ids: ["b1", "b2", "b3"], madeAt: { b1: "2026-11-05T12:00:01.000Z", b2: "2026-11-05T12:00:02.000Z" } }, listed);
  assert.deepEqual(swept, {
    released: [
      { id: "b1", tag: "ar-run-1-1", createdAt: "2026-11-05T12:00:01.000Z" },
      { id: "b2", tag: "ar-run-1-1", createdAt: "2026-11-05T12:00:02.000Z" },
      { id: "b3", tag: "ar-run-1-1", createdAt: "2026-11-05T12:00:09.000Z" },
    ],
    failed: [],
    creating: [],
  });
  assert.equal(raceReleasedSessions({ tag: "t", ids: ["b9"] }, {}).released[0].createdAt, null, "unknown, never a made-up time");
});

test("a saver's create that failed and left no browser is settled before custody's findByTag frees its claim", async (t) => {
  t.after(resetBrowserComputerHoldings);
  const s = stand({ ...ALL, profiles: { settleMs: 5_000 } }, { createFails: { code: "unreachable", message: "stand did not answer" } });
  const slept = [];
  const provider = claimBrowserProvider(planeBrowser(s.provider, RUN), { signIn: { name: "default", pointer: "ctx-7" }, sleep: async (ms) => void slept.push(ms) });
  await assert.rejects(provider.create({ ...SPEC, profile: { name: "default", save: true } }, signal()), /did not answer/);
  assert.deepEqual(await provider.findByTag(SPEC.tag), []);
  assert.deepEqual(slept, [5_000], "the vendor may still be writing the profile back");
  assert.deepEqual(await provider.findByTag(SPEC.tag), []);
  assert.deepEqual(slept, [5_000], "a tag that holds no saver is not waited for");
});

test("a session a dead claim left (a lower epoch's labels) is released when the next claim starts the plane's browser", async (t) => {
  t.after(resetBrowserComputerHoldings);
  const s = stand(ALL);
  const lost = await claimBrowserProvider(planeBrowser(s.provider, { ...RUN, epoch: 2 })).create(SPEC, signal());
  const slept = [];
  const before = Date.now();
  const swept = await releaseOlderBrowsers(s.provider, RUN, { sleep: async (ms) => void slept.push(ms) });
  assert.deepEqual(s.calls.filter((call) => call.op === "release").map((call) => call.id), [lost.id]);
  assert.deepEqual([...swept.keys()], [lost.id], "the ones it released are handed back (ClaimBrowser.sweptOlder), with when it answered");
  assert.ok(Date.parse(swept.get(lost.id)) >= before && Date.parse(swept.get(lost.id)) <= Date.now());
  assert.deepEqual(slept, [], "a provider that writes no profile back after a session is not waited for");
});

test("the plane's browser a claim opens carries the older sessions its sweep released, by id with when the sweep answered (sweptOlder), so an owed one is charged to then; one with nothing released, or not swept, carries none", async (t) => {
  t.after(resetBrowserComputerHoldings);
  const s = stand(ALL);
  const lost = await claimBrowserProvider(planeBrowser(s.provider, { ...RUN, epoch: 2 })).create(SPEC, signal());
  const before = Date.now();
  const browser = await openPlaneBrowser(s.provider, RUN, { sleep: async () => {} });
  assert.deepEqual(s.calls.filter((call) => call.op === "release").map((call) => call.id), [lost.id]);
  assert.deepEqual([...(browser.sweptOlder ?? new Map()).keys()], [lost.id], "the swept session rides on the browser the tool opens");
  const at = Date.parse(browser.sweptOlder.get(lost.id));
  assert.ok(at >= before && at <= Date.now());
  assert.equal(browser.provider, planeBrowser(s.provider, RUN).provider, "it is the plane's browser");
  assert.equal((await openPlaneBrowser(s.provider, RUN, { sleep: async () => {} })).sweptOlder, undefined, "a sweep that released none hands nothing over");
  await claimBrowserProvider(planeBrowser(s.provider, { ...RUN, epoch: 2 })).create({ ...SPEC, tag: "ar-run-1-2" }, signal());
  const released = s.calls.filter((call) => call.op === "release").length;
  assert.equal((await openPlaneBrowser(s.provider, RUN, { sweep: false })).sweptOlder, undefined, "not swept: nothing released, nothing handed over");
  assert.equal(s.calls.filter((call) => call.op === "release").length, released);
});

test("after it ends a dead claim's session, the plane waits out the provider's settle time, so the next session reads what that one saved", async (t) => {
  t.after(resetBrowserComputerHoldings);
  const s = stand({ ...ALL, profiles: { settleMs: 5_000 } });
  const slept = [];
  await releaseOlderBrowsers(s.provider, RUN, { sleep: async (ms) => void slept.push(ms) });
  assert.deepEqual(slept, [], "nothing ended, nothing waited");
  await claimBrowserProvider(planeBrowser(s.provider, { ...RUN, epoch: 2 })).create(SPEC, signal());
  await releaseOlderBrowsers(s.provider, RUN, { sleep: async (ms) => void slept.push(ms) });
  assert.deepEqual(slept, [5_000]);
});

// Two servers on one vendor account, each with a run of the same id, and a run made again under a freed id: a claim's
// sweep (releaseOlderBrowsers, openPlaneBrowser) ends this server's run's dead sessions alone. Another server's session of
// the same run id at a lower epoch, and one of this server's earlier run of the id, are not this claim's to end; theirs
// end at their own server's claim or run end, or at the vendor's lifetime.
test("a claim's sweep releases this server's run's older sessions alone: never another server's of the same run id, nor one of this server's earlier run of the id, at any epoch", async (t) => {
  t.after(resetBrowserComputerHoldings);
  const s = stand(ALL);
  const lost = await claimBrowserProvider(planeBrowser(s.provider, { ...RUN, epoch: 2 })).create(SPEC, signal());
  const foreign = await claimBrowserProvider(planeBrowser(s.provider, { ...RUN, epoch: 1, server: OTHER_SERVER })).create({ ...SPEC, tag: "ar-run-1-f" }, signal());
  const earlier = await claimBrowserProvider(planeBrowser(s.provider, { ...RUN, epoch: 2, startedAt: RUN.startedAt - 3_600_000 })).create({ ...SPEC, tag: "ar-run-1-e" }, signal());
  assert.equal(s.browsers.get(foreign.id).labels["agentrun.run.server"], OTHER_SERVER);
  assert.equal(s.browsers.get(earlier.id).labels["agentrun.run.start"], String(RUN.startedAt - 3_600_000));
  const browser = await openPlaneBrowser(s.provider, RUN, { sleep: async () => {} });
  assert.deepEqual(s.calls.filter((call) => call.op === "release").map((call) => call.id), [lost.id]);
  assert.deepEqual([...browser.sweptOlder.keys()], [lost.id]);
  assert.equal(s.browsers.get(foreign.id).running, true, "another server's session runs on");
  assert.equal(s.browsers.get(earlier.id).running, true, "this server's earlier run's session runs on");
  assert.deepEqual(s.calls.filter((call) => call.op === "list").at(-1).labels, { "agentrun.run": "run-1", "agentrun.run.server": RUN.server, "agentrun.run.start": String(RUN.startedAt) }, "listed by the run, its server and its start");
});

test("a provider that is no browser, or a browser that declares no features, is refused in browser_unavailable's words", () => {
  const capabilities = { lifetime: "vendor", network: ["open"], isolation: "vm", os: "linux", daemon: "none", groups: [], maxLifetimeMs: 1, release: ["delete"] };
  assert.throws(() => planeBrowser({ id: "docker", capabilities: () => ({ ...capabilities, kind: "linux" }) }, RUN), (error) => error.failure?.code === "browser_unavailable" && /gives no browser/.test(error.message));
  assert.throws(() => planeBrowser({ id: "bare", capabilities: () => ({ ...capabilities, kind: "browser" }) }, RUN), (error) => error.failure?.code === "browser_unavailable" && /gives no browser/.test(error.message));
});
