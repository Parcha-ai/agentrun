// robots.txt for the pages a run fetches (fetch-robots.ts): a run's first 10 new pages of a host go as asked; past them, a
// page goes only where the host's robots.txt allows it for AgentRun, or for "*" where it names no group for AgentRun.
// robots.txt is fetched through the public-host guard with AgentRun's User-Agent and kept a while per run; a 4xx allows
// every page, and a host that doesn't answer it is read as allowing every page and asked again sooner. web_fetch and
// web_save both check, on the fake network (no socket).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { forgetFetchBudgets } from "../dist/fetch-budget.js";
import { ROBOTS_FREE_PAGES, ROBOTS_MAX_BYTES, ROBOTS_RETRY_MS, ROBOTS_TTL_MS, robotsAllows, robotsFor, robotsRules } from "../dist/fetch-robots.js";
import { TOOL_PLANE_ENV } from "../dist/tool-plane.js";
import { TOOLS } from "../dist/tools.js";
import { fetchFor } from "../dist/web-fetch.js";
import { FAUX_WEB_ENV } from "../dist/web-run.js";
import { dials } from "./fixtures/faux-web-robots.mjs";
import { FAUX } from "./support.mjs";
import { localWorkspace } from "../dist/workspace/index.js";

const FAUX_WEB_ROBOTS = new URL("./fixtures/faux-web-robots.mjs", import.meta.url).pathname;
/** The User-Agent serve's fetches of a run's URLs send: `AgentRun/<serve's version> (+<the public repository>)`. */
const AGENTRUN_UA = `AgentRun/${JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version} (+https://github.com/Parcha-ai/agentrun)`;
const REFUSED = /^refused: robots\.example's robots\.txt does not allow AgentRun to fetch \/private\/[^ ]+, so it was not fetched\. A run fetches its first 10 new pages of a host as asked; past those, only pages the host's robots\.txt allows\./;

test("robots.txt is read for AgentRun as RFC 9309 says: its own group over '*', the longest matching rule, Allow on a tie, * and $", () => {
  const rows = [
    ["its own group over '*'", "User-agent: *\nDisallow: /\n\nUser-agent: AgentRun\nDisallow: /private/", { "/": true, "/private/a": false }],
    ["'*' where none names it", "User-agent: Googlebot\nDisallow: /\n\nUser-agent: *\nDisallow: /tmp/", { "/a": true, "/tmp/x": false }],
    ["named in any case, with a version", "User-agent: agentrun/2.1\nDisallow: /a", { "/a/b": false, "/b": true }],
    ["its groups merged", "User-agent: AgentRun\nDisallow: /a\n\nUser-agent: *\nDisallow: /\n\nUser-agent: AGENTRUN\nDisallow: /b", { "/a": false, "/b": false, "/c": true }],
    ["one group for several crawlers", "User-agent: Other\nUser-agent: AgentRun\nDisallow: /x", { "/x": false, "/y": true }],
    ["the longest match decides", "User-agent: *\nDisallow: /docs\nAllow: /docs/public", { "/docs/public/a": true, "/docs/secret": false }],
    ["Allow on a tie", "User-agent: *\nDisallow: /page\nAllow: /page", { "/page": true }],
    ["* and $", "User-agent: *\nDisallow: /*.pdf$\nDisallow: /*?session=", { "/a/b.pdf": false, "/a/b.pdf?x=1": true, "/a?session=9": false, "/a?x=1": true }],
    ["an empty Disallow allows every page, even beside '*'", "User-agent: AgentRun\nDisallow:\n\nUser-agent: *\nDisallow: /", { "/anything": true }],
    ["a rule before any user-agent line is no rule", "Disallow: /\nUser-agent: *\nDisallow: /tmp", { "/": true, "/tmp": false }],
    ["comments, CRLF and a byte-order mark", "﻿User-agent: * # everyone\r\nDisallow: /cgi-bin/ # scripts\r\nSitemap: https://robots.example/sitemap.xml\r\n", { "/cgi-bin/x": false, "/": true }],
    ["a path outside ASCII, as a URL encodes it", "User-agent: *\nDisallow: /café", { "/caf%C3%A9/menu": false, "/cafe": true }],
    ["an escaped unreserved character is that character; an escaped reserved one is not", "User-agent: *\nDisallow: /private/\nDisallow: /%7Euser/\nDisallow: /a%2fb", { "/%70rivate/notes": false, "/%70%72ivate/": false, "/~user/x": false, "/a%2Fb": false, "/a/b": true }],
    ["empty or not robots.txt at all", "<html><body>Not found</body></html>", { "/": true, "/private": true }],
  ];
  for (const [name, text, paths] of rows) {
    const rules = robotsRules(text);
    for (const [path, allowed] of Object.entries(paths)) assert.equal(robotsAllows(rules, path), allowed, `${name}: ${path}`);
  }
});

/** A Robots on a clock a test moves, its robots.txt answered by `answer(url)` (a PublicAnswer, or a throw). */
function clocked(answer) {
  const clock = { now: 0 };
  const asked = [];
  let refusals = 0;
  const robots = robotsFor({ fetch: async (url, options) => (asked.push({ url, options }), answer(url)), now: () => clock.now, refused: () => void refusals++ });
  return { clock, asked, robots, refusals: () => refusals };
}

const ROBOTS_200 = { status: 200, contentType: "text/plain", body: "User-agent: *\nDisallow: /private/\n" };

test("a run's first 10 new pages of a host go unasked, a page asked again counted once; past them robots.txt is fetched once and kept, a page it disallows refused in words naming it", async () => {
  const { asked, robots, refusals } = clocked(async () => ROBOTS_200);
  for (let n = 1; n <= ROBOTS_FREE_PAGES; n++) assert.equal(await robots.check(`https://robots.example/private/${n}#part`), undefined, `page ${n}`);
  assert.equal(await robots.check("https://robots.example/private/1"), undefined, "a first page asked again");
  assert.deepEqual(asked, [], "robots.txt not fetched for a run's first pages");

  const [refused, allowed, again] = await Promise.all([robots.check("https://robots.example/private/11"), robots.check("https://robots.example/open"), robots.check("https://robots.example/private/12")]);
  assert.match(`refused: ${refused}`, REFUSED);
  assert.equal(allowed, undefined);
  assert.match(`refused: ${again}`, REFUSED);
  assert.deepEqual(asked.map(({ url }) => url), ["https://robots.example/robots.txt"], "one fetch for the pages asked about while it ran");
  assert.equal(asked[0].options.maxBytes, ROBOTS_MAX_BYTES);
  assert.equal(asked[0].options.cut, true, "a robots.txt over the cap is read to it, not refused");
  assert.ok(asked[0].options.signal instanceof AbortSignal, "bounded in time");
  assert.equal(refusals(), 1, "logged once an origin");

  assert.equal(await robots.check("https://other.example/private/1"), undefined, "another host has its own first pages");
  assert.match(`refused: ${await robots.check("http://robots.example/private/13")}`, REFUSED, "a host's first pages are counted across schemes");
  assert.deepEqual(asked.map(({ url }) => url), ["https://robots.example/robots.txt", "http://robots.example/robots.txt"], "each origin's own robots.txt");
});

test("robots.txt answered 4xx allows every page for an hour; one not answered (5xx, a timeout, a refusal) allows every page and is asked again after 5 minutes", async () => {
  for (const [name, answer, keptMs] of [
    ["404", async () => ({ status: 404, contentType: "text/html", body: null }), ROBOTS_TTL_MS],
    ["401", async () => ({ status: 401, contentType: "text/html", body: null }), ROBOTS_TTL_MS],
    ["503", async () => ({ status: 503, contentType: "text/html", body: null }), ROBOTS_RETRY_MS],
    ["a timeout", async () => { throw Object.assign(new Error("timed out"), { name: "TimeoutError" }); }, ROBOTS_RETRY_MS],
    ["a refusal", async () => { throw Object.assign(new Error("refused: text/x is not text"), { failure: { code: "refused" } }); }, ROBOTS_RETRY_MS],
  ]) {
    const { clock, asked, robots } = clocked(answer);
    for (let n = 0; n < ROBOTS_FREE_PAGES; n++) await robots.check(`https://robots.example/p${n}`);
    assert.equal(await robots.check("https://robots.example/private/a"), undefined, name);
    clock.now = keptMs - 1;
    assert.equal(await robots.check("https://robots.example/private/b"), undefined, name);
    assert.equal(asked.length, 1, `${name}: kept`);
    clock.now = keptMs;
    await robots.check("https://robots.example/private/c");
    assert.equal(asked.length, 2, `${name}: asked again`);
  }
});

test("robots.txt is fetched again after an hour, and its new rules apply", async () => {
  let body = "User-agent: *\nDisallow:\n";
  const { clock, asked, robots } = clocked(async () => ({ status: 200, contentType: "text/plain", body }));
  for (let n = 0; n < ROBOTS_FREE_PAGES; n++) await robots.check(`https://robots.example/p${n}`);
  assert.equal(await robots.check("https://robots.example/private/a"), undefined);
  body = ROBOTS_200.body;
  clock.now = ROBOTS_TTL_MS - 1;
  assert.equal(await robots.check("https://robots.example/private/b"), undefined, "the kept rules");
  clock.now = ROBOTS_TTL_MS;
  assert.match(`refused: ${await robots.check("https://robots.example/private/c")}`, REFUSED);
  assert.equal(asked.length, 2);
});

/** A run's environment on the robots network (fixtures/faux-web-robots.mjs), web_fetch on the kernel. */
const runEnv = () => ({ [TOOL_PLANE_ENV]: JSON.stringify({ web_fetch: "kernel" }), AGENTRUN_SERVE_FAUX: FAUX, [FAUX_WEB_ENV]: FAUX_WEB_ROBOTS });

test("web_fetch: past a run's first 10 pages of a host, a page its robots.txt disallows for AgentRun is refused unsent and counts nothing; robots.txt is fetched once, with AgentRun's User-Agent; pages it allows go", async (t) => {
  // A run's budget of 11 pages a minute on a clock that stands still: a refused page that counted would spend the 11th.
  forgetFetchBudgets({ run: { minute: 11, hour: 100 }, now: () => 0, log: () => undefined });
  t.after(() => forgetFetchBudgets());
  dials.length = 0;
  const env = runEnv();
  const { default: net } = await import(FAUX_WEB_ROBOTS);
  for (let n = 1; n <= 10; n++) assert.equal((await fetchFor(env, `https://robots.example/p${n}`, net())).ok, true, `page ${n}`);

  const refused = await fetchFor(env, "https://robots.example/private/notes", net());
  assert.equal(refused.ok, false);
  assert.match(refused.refused ?? "", REFUSED);
  assert.equal(dials.some(([url]) => url.includes("/private/")), false, "the page is never dialled");
  assert.deepEqual(dials.filter(([url]) => url.endsWith("/robots.txt")), [["https://robots.example/robots.txt", AGENTRUN_UA]]);

  assert.equal((await fetchFor(env, "https://robots.example/p11", net())).ok, true, "allowed for AgentRun, though '*' is kept out: and the budget's 11th");
  assert.match((await fetchFor(env, "https://robots.example/p12", net())).refused ?? "", /reached web_fetch's limit of 11 new pages a minute/, "the budget still counts");
  assert.equal(dials.filter(([url]) => url.endsWith("/robots.txt")).length, 1, "kept");
});

test("web_save: past a run's first 10 files of a host, a URL its robots.txt disallows is refused before anything is downloaded, and so is a redirect into one", async (t) => {
  dials.length = 0;
  const work = await mkdtemp(join(tmpdir(), "robots-save-"));
  t.after(() => rm(work, { recursive: true, force: true }));
  const host = { where: { root: work, work, ref: { id: "run-1" } }, workspace: localWorkspace(work), env: { AGENTRUN_SERVE_FAUX: "1", [FAUX_WEB_ENV]: FAUX_WEB_ROBOTS }, install() {} };
  const { tools: [save] } = await TOOLS.web_save.bind(host);
  const saved = async (url, path) => JSON.parse((await save.execute({ url, path }, {}, undefined)).output[0].text);
  for (let n = 1; n <= 10; n++) assert.equal((await saved(`https://robots.example/files/${n}.png`, `media/${n}.png`)).ok, true, `file ${n}`);

  const refused = await saved("https://robots.example/private/cat.png", "media/cat.png");
  assert.equal(refused.ok, false);
  assert.match(refused.refused ?? "", REFUSED);
  const hopped = await saved("https://hop.example/go", "media/hop.png");
  assert.equal(hopped.ok, false);
  assert.match(hopped.refused ?? "", REFUSED, "a redirect to another host is asked about before it is dialled");
  assert.equal(dials.some(([url]) => url.includes("/private/")), false, "neither is dialled");
  assert.deepEqual(dials.filter(([url]) => url.endsWith("/robots.txt")), [["https://robots.example/robots.txt", AGENTRUN_UA]]);
  assert.equal((await saved("https://robots.example/files/11.png", "media/11.png")).ok, true, "a file it allows");
});
