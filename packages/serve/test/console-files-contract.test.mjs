// Record writeHead and end before Node can discard a HEAD body or add transport headers.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { answerHost, answerPage, SHARE_PAGE_CSP } from "../dist/page.js";
import { shareHost, SHARE_HOST_CSP } from "../dist/share-host.js";
import { scratch } from "./support.mjs";

const consolePolicy = "41016a0036df4ed7e3a5c82f9084e59c48b20d63d4b885ca43398e3328de2eba";
const sharePolicy = "4de69782de743613c667e496c9259b97344a31afaff3b7790c7f26e9d6347f1d";
const framePolicy = "50507fe1954738b261b8b4fef89e32480e0af30a1648342130b8dcdb9c8a3e40";
const immutable = "public, max-age=31536000, immutable";
const html = "text/html; charset=utf-8";
const digest = (value) => createHash("sha256").update(value).digest("hex");
const preview = '<link href="./assets/a.css"><script src="./assets/a.js"></script> ./assets/plain';
const published = '<link href="/r/_assets/a.css"><script src="/r/_assets/a.js"></script> ./assets/plain';

async function response(handle, path, method = "GET") {
  const { promise, resolve, reject } = Promise.withResolvers();
  const req = { method, url: path, headers: { host: "localhost:7340", accept: "text/html" }, socket: { localPort: 7340 } };
  const writes = [];
  const res = {
    getHeader(name) { return name === "x-request-id" ? "fixture" : undefined; },
    writeHead(status, headers) {
      writes.push(status, Object.entries(headers).map(([k, v]) => [k, k === "content-security-policy" ? digest(v) : v]));
    },
    end(body) { writes.push(body); resolve(writes); },
    destroy() { reject(new Error("unexpected destroy")); },
  };
  const timer = setTimeout(() => reject(new Error("missing end for " + path)), 10_000);
  try {
    const handled = handle(req, res, path);
    if (typeof handled === "boolean") assert.equal(handled, true, path);
    const [, result] = await Promise.all([handled, promise]);
    return result;
  } finally {
    clearTimeout(timer);
  }
}

function headers(policy, cache) {
  return [
    ["content-security-policy", policy], ["x-content-type-options", "nosniff"],
    ["referrer-policy", "no-referrer"], ["cache-control", cache],
  ];
}

async function check(handle, path, status, type, content, { policy = consolePolicy, cache = "no-store", extra = [] } = {}) {
  const bytes = Buffer.from(content);
  const fields = [...headers(policy, cache), ["content-type", type], ["content-length", bytes.length], ...extra];
  for (const method of ["GET", "HEAD"]) {
    assert.deepEqual(await response(handle, path, method), [status, fields, method === "HEAD" ? undefined : bytes], method + " " + path);
  }
}

async function fixture(t) {
  const data = await scratch(t);
  const dir = join(data, "ui");
  await mkdir(join(dir, "assets"), { recursive: true });
  const page = (req, res, raw) => answerPage(req, res, raw, { console: dir });
  return { dir, data, page };
}

test("console and frame use distinct policies and count bytes even for HEAD", async (t) => {
  const { dir, page } = await fixture(t);
  await writeFile(join(dir, "index.html"), "Résumé");
  await writeFile(join(dir, "artifact-frame.html"), "frame");
  await check(page, "/", 200, html, "Résumé");
  await check(page, "/artifact-frame.html", 200, html, "frame", { policy: framePolicy });
});

test("hashed assets keep their types, bytes and cache headers under both console paths", async (t) => {
  const { dir, page } = await fixture(t);
  for (const [ext, type] of [
    ["js", "text/javascript; charset=utf-8"], ["css", "text/css; charset=utf-8"],
    ["woff", "font/woff"], ["woff2", "font/woff2"],
  ]) {
    const name = "chunk.v1." + ext;
    const bytes = Buffer.from([0, 255, 128, 42]);
    await writeFile(join(dir, "assets", name), bytes);
    for (const prefix of ["/assets/", "/share/assets/"]) await check(page, prefix + name, 200, type, bytes, { cache: immutable });
  }
});

const missing = (handle, raw) => check(handle, raw, 404, "application/json", JSON.stringify({
  error: { code: "not_found", message: "no file " + raw + " in the console", retryable: false, request_id: "fixture" },
}));

test("console file refusals keep the raw path and the request id", async (t) => {
  const { dir, data, page } = await fixture(t);
  await mkdir(join(dir, "assets", "folder.js"));
  await writeFile(join(dir, "assets", ".hidden.js"), "hidden");
  await writeFile(join(dir, "assets", "a%20b.js"), "literal percent");
  await writeFile(join(data, "outside.js"), "outside");
  await symlink(join(data, "outside.js"), join(dir, "assets", "link.js"));
  for (const name of ["missing.js", "folder.js", ".hidden.js", "link.js", "a%20b.js", "a.txt"]) await missing(page, "/assets/" + name);
  await missing(shareHost({ data, console: dir }), "/r/_assets/a%20b.js");
});

test("a missing console keeps a refusal status and the exact installation advice", async (t) => {
  const { dir, page } = await fixture(t);
  const advice = "This server was built without its console: run pnpm install --frozen-lockfile && pnpm run build at the repository's root, which builds the console first, then start the server again.\n";
  await check(page, "/", 404, "text/plain; charset=utf-8", advice);
  await check((req, res) => answerPage(req, res, "/", { console: dir }), "/?launch=invalid", 401, "text/plain; charset=utf-8", advice);
  const body = JSON.stringify({ error: { code: "method_not_allowed", message: "the console answers GET and HEAD; POST is not one", retryable: false, request_id: "fixture" } });
  assert.deepEqual(await response(page, "/", "POST"), [405, [
    ...headers(consolePolicy, "no-store"), ["content-type", "application/json"],
    ["content-length", Buffer.byteLength(body)], ["allow", "GET, HEAD"],
  ], Buffer.from(body)]);
});

test("hosted pages rewrite only asset attributes and keep their own status and policy", async (t) => {
  const { data, dir } = await fixture(t);
  assert.equal(digest(SHARE_PAGE_CSP), sharePolicy);
  assert.equal(SHARE_HOST_CSP, SHARE_PAGE_CSP);
  await writeFile(join(dir, "share.html"), preview);
  const local = (req, res, raw) => {
    req.headers.cookie = "agentrun-7340=fixture";
    return answerPage(req, res, raw, { console: dir, sessions: { holds: () => true } });
  };
  await check(local, "/share/run", 200, html, preview, { policy: sharePolicy });
  const live = "a".repeat(26), deleted = "b".repeat(26), unknown = "c".repeat(26);
  for (const meta of [{ id: live }, { id: deleted, deleted_at: "2026-01-01T00:00:00Z" }]) {
    const folder = join(data, "shares", meta.id);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "meta.json"), JSON.stringify(meta));
  }
  const host = shareHost({ data, console: dir });
  for (const [id, status] of [[live, 200], [deleted, 410], [unknown, 404]]) {
    await check(host, "/r/" + id, status, html, published, { policy: sharePolicy, extra: [["x-robots-tag", "noindex"]] });
  }
});

test("hosted assets retain noindex and refuse HTML even when it exists", async (t) => {
  const { data, dir } = await fixture(t);
  const host = shareHost({ data, console: dir });
  for (const name of ["a.js", "bundle.JS"]) {
    await writeFile(join(dir, "assets", name), "asset");
    await check(host, "/r/_assets/" + name, 200, "text/javascript; charset=utf-8", "asset", {
      cache: immutable, policy: sharePolicy, extra: [["x-robots-tag", "noindex"]],
    });
  }
  await writeFile(join(dir, "assets", "a.html"), "html");
  await missing(host, "/r/_assets/a.html");
  await missing(host, "/r/_assets/not-here.js");
});

for (const name of ["upper.HTML", "mixed.HtMl"]) {
  test(`hosted assets refuse ${name} even when the file exists`, async (t) => {
    const { data, dir } = await fixture(t);
    await writeFile(join(dir, "assets", name), "html");
    await missing(shareHost({ data, console: dir }), "/r/_assets/" + name);
  });
}

test("page and moved-host redirects keep distinct statuses and the same header order", async (t) => {
  const { page } = await fixture(t);
  const moved = (req, res) => answerHost(req, res, { from: "localhost", to: "https://next.example" }, undefined, assert.fail);
  const expected = (status, location) => [status, [...headers(consolePolicy, "no-store"), ["location", location], ["content-length", 0]], undefined];
  assert.deepEqual(await response(page, "/console"), expected(303, "/"));
  assert.deepEqual(await response(moved, "/"), expected(308, "https://next.example/"));
});
