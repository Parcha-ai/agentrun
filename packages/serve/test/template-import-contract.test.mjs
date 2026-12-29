import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, request, ServerResponse } from "node:http";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { openStore } from "../dist/store/index.js";
import { call, serve, serverLog } from "./support.mjs";

const origin = "https://templates.example";
const upload = "/v2/templates/import";
const path = "/v2/templates/upload%3Anotes";
const source = "github:studio/notes@main";
const commit = "a".repeat(40);
const digest = (text) => createHash("sha256").update(text).digest("hex");
const manifest = (version) => `---
name: notes
version: ${version}
description: Index notes.
tools: []
---
Keep the accents in café.
`;
const files = (version) => [
  { path: "agent.md", encoding: "utf8", content: manifest(version) },
  { path: "skills/sort/SKILL.md", encoding: "utf8", content: "---\nname: sort\ndescription: Sort the notes.\n---\nSort by author.\n" },
];

// SHA-256 over each complete HTTP body, including the order of the import-only fields.
const expected = {
  preview: "20f83138d033b87f6ed64a66e80ecc2f1cddef18e80465f64bc191f59ffabdbf",
  missing: "9c991508d38b3212638536cedbe2f745912f99cb214d0e0dd314a43c4bb9832d",
  created: "d243613b02b98dd00de661e021acdbb147128e904fb46e3f9c3d2b28ba78ebfa",
  detail: "f4f6b358b8a56069a362c4a68538ac9b2f88a7273a4513fea1e0a38259093e15",
  replaced: "87d744df58810874345f9f5a62bc88215fe7cb2ab5640bfb19726416e2469200",
  stale: "e581c06d9f9029a6a885c689ba3be0361d31c5a20f4f0f430f96c4113fd38a79",
  latest: "b8483cb8c48bc2c08e3f467df70e1c746129dbab7491ee4eb45752594fafa84a",
  empty: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  second: "b4c595163c9ea440df1ffb7f0823139737ae1cb77f150b39fb20a048cafe76e2",
  tooLarge: "1bbc90fe6a7967e3ec57d2ce5670aac67b4826afc391921f5c1e861b41d28cae",
  remotePreview: "6dd7bb5d35046e8a74043148a765eba4ad603eb71291c1b6a223d5b6b634c360",
  untrusted: "0ec08a258360c7d300912fead289de4e7c6d150d024b44f14cca9a75019533bc",
  noRemote: "9e503048937108d14269364f6072d7b349b1dc0c751b1b2fa84dcac8301bb439",
  remoteStored: "d741cf8b23ae977de9c247391370f3e69dad9fa70c71729e09452c01c5385663",
  remoteDetail: "26369fa6d0f7cdb6271246c77ace4f64268ed557ff9521d5a55146a6bf3e2dbd",
};

async function fixture(t, options = {}) {
  const log = serverLog(t);
  const server = await serve(t, { publicUrl: origin, runner: false, ...options });
  t.after(() => assert.ok(!log.text().includes(server.token), "token in server log"));
  const headers = { authorization: `Bearer ${server.token}`, "content-type": "application/json", "x-request-id": "import" };
  const port = Number(new URL(server.baseUrl).port);
  async function read(label, method, target, status, body, workspace) {
    const reply = await call(port, {
      method, path: target, body,
      headers: { ...headers, ...(workspace ? { "agentrun-workspace": workspace } : {}) },
    });
    assert.ok(!reply.text.includes(server.token) && !JSON.stringify(reply.headers).includes(server.token), "token in response");
    assert.equal(reply.status, status, reply.text.slice(0, 300));
    assert.equal(digest(reply.text), expected[label], label);
    if (status === 204) {
      assert.equal(reply.headers["cache-control"], "no-store");
      assert.equal(reply.text, "");
    }
    return reply.json;
  }
  return { read, port, headers };
}

test("catalog code has no runtime import of the template import service", () => {
  const code = readFileSync(new URL("../dist/routes/template-catalog.js", import.meta.url), "utf8");
  assert.doesNotMatch(code, /["'](?:\.\.\/)+template-import\.js["']/);
});

test("preview, create, detail and replace preserve package bytes and the console links", async (t) => {
  const { read } = await fixture(t);
  const first = { files: files("1.0.0") };
  const preview = await read("preview", "POST", upload, 200, { ...first, dry_run: true });
  assert.equal(preview.console_url, origin + "/#/templates");
  assert.equal(preview.stored, false);
  await read("missing", "GET", path, 404);
  const created = await read("created", "POST", upload, 201, first);
  assert.equal(created.console_url, origin + "/#/templates/upload%3Anotes");
  assert.deepEqual(created.template, preview.template);
  assert.equal(created.stored, true);
  assert.equal(created.replaced, null);
  const detail = await read("detail", "GET", path, 200);
  assert.deepEqual(detail.template, created.template);
  assert.equal(detail.skill_files["sort/SKILL.md"], first.files[1].content);
  const next = await read("replaced", "POST", upload, 201, { files: files("2.0.0") });
  assert.equal(next.replaced, created.template.sha);
  const stale = await read("stale", "DELETE", path + "?sha=" + created.template.sha, 412);
  assert.equal(stale.error.code, "precondition_failed");
  const latest = await read("latest", "GET", path, 200);
  assert.equal(latest.template.sha, next.template.sha);
  await read("empty", "DELETE", path + "?sha=" + next.template.sha, 204);
  await read("missing", "DELETE", path, 404);
});

test("a conditional delete can remove only the copy in the caller's workspace", async (t) => {
  const { read } = await fixture(t, { apiOnly: true });
  const one = await read("created", "POST", upload, 201, { files: files("1.0.0") }, "one");
  const remove = path + "?sha=" + one.template.sha;
  await read("missing", "DELETE", remove, 404, undefined, "two");
  await read("detail", "GET", path, 200, undefined, "one");
  const two = await read("second", "POST", upload, 201, { files: files("2.0.0") }, "two");
  assert.equal(two.replaced, null);
  await read("stale", "DELETE", remove, 412, undefined, "two");
  await read("empty", "DELETE", remove, 204, undefined, "one");
  await read("missing", "GET", path, 404, undefined, "one");
  await read("latest", "GET", path, 200, undefined, "two");
});

test("the upload envelope accepts its last byte and refuses the next before parsing JSON", async (t) => {
  const { read } = await fixture(t);
  const limit = Math.ceil((8 * 1024 * 1024 * 4) / 3) + 1024 * 1024;
  const text = JSON.stringify({ dry_run: true, files: files("1.0.0") });
  const padded = text + " ".repeat(limit - Buffer.byteLength(text));
  await read("preview", "POST", upload, 200, padded);
  const refusal = await read("tooLarge", "POST", upload, 413, padded + "!");
  assert.equal(refusal.error.code, "payload_too_large");
  await read("missing", "GET", path, 404);
});

// A single small agent.md under the repository root in a tar.gz response.
function archive() {
  const content = Buffer.from(manifest("1.0.0"));
  const header = Buffer.alloc(512);
  header.write("studio-notes/agent.md");
  header.write(content.length.toString(8).padStart(11, "0"), 124);
  header.write("        0", 148);
  header.write("ustar", 257);
  const sum = header.reduce((total, byte) => total + byte, 0);
  header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  return gzipSync(Buffer.concat([header, content, Buffer.alloc(1536 - content.length)]));
}

async function repository(t, answer) {
  const seen = [];
  const github = createServer((req, res) => {
    if (!req.url.startsWith("/repos/")) return res.writeHead(404).end();
    seen.push(req.url);
    assert.equal(req.headers.authorization, undefined);
    answer(req, res);
  });
  github.listen(0, "127.0.0.1");
  await once(github, "listening");
  t.after(() => {
    github.closeAllConnections();
    github.close();
  });
  const server = await fixture(t, { templateImportApi: "http://127.0.0.1:" + github.address().port });
  return { ...server, seen };
}

test("preview leaves the publisher untrusted and only a confirmed import stores the package", async (t) => {
  const { read, seen } = await repository(t, (req, res) => {
    if (req.url === "/repos/studio/notes/commits/main") return res.end(commit);
    if (req.url === "/repos/studio/notes/tarball/" + commit) return res.end(archive());
    res.writeHead(404).end();
  });
  const preview = await read("remotePreview", "POST", upload, 200, { source, dry_run: true });
  assert.equal(preview.publisher_trusted, false);
  assert.equal(preview.console_url, origin + "/#/templates/install?src=" + encodeURIComponent(source));
  const refused = await read("untrusted", "POST", upload, 422, { source });
  assert.equal(refused.error.fields[0].field, "trust_publisher");
  const remote = "/v2/templates/github%3Astudio%2Fnotes";
  await read("noRemote", "GET", remote, 404);
  const stored = await read("remoteStored", "POST", upload, 201, { source, trust_publisher: true });
  assert.equal(stored.publisher_trusted, true);
  assert.equal(stored.console_url, origin + "/#/templates/github%3Astudio%2Fnotes");
  await read("remoteDetail", "GET", remote, 200);
  assert.deepEqual(seen, Array(3).fill(["/repos/studio/notes/commits/main", "/repos/studio/notes/tarball/" + commit]).flat());
});

test("closing the client response aborts the pending repository read before any package is stored", { timeout: 30_000 }, async (t) => {
  const templateImportApi = "http://127.0.0.1:9";
  const { port, headers, read } = await fixture(t, { templateImportApi });
  const pending = Promise.withResolvers();
  const release = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (url, options) => {
    if (String(url) !== templateImportApi + "/repos/studio/notes/commits/main") return fetch(url, options);
    pending.resolve(options.signal);
    return release.promise;
  });
  // Wait for the server's close listeners to run, even if none of them aborted the read.
  const emit = ServerResponse.prototype.emit;
  t.mock.method(ServerResponse.prototype, "emit", function (event, ...args) {
    const result = emit.call(this, event, ...args);
    if (event === "close" && this.req?.url === upload) closed.resolve();
    return result;
  });
  const client = request({ host: "127.0.0.1", port, method: "POST", path: upload, headers });
  client.on("error", (error) => assert.equal(error.code, "ECONNRESET"));
  client.end(JSON.stringify({ source }));
  try {
    const signal = await pending.promise;
    assert.equal(signal.aborted, false);
    client.destroy();
    await closed.promise;
    assert.equal(signal.aborted, true);
  } finally {
    release.resolve(new Response(null, { status: 404 }));
    client.destroy();
  }
  await read("noRemote", "GET", "/v2/templates/github%3Astudio%2Fnotes", 404);
});

test("a replacement between the stamp and the conditional delete returns the same 412 as a stale URL", async (t) => {
  const calls = [];
  let rows;
  const { read } = await fixture(t, {
    apiOnly: true,
    openStore: async (config) => {
      const store = await openStore(config);
      rows = store.importedTemplates;
      return store;
    },
  });
  const one = await read("created", "POST", upload, 201, { files: files("1.0.0") }, "one");
  const two = await read("second", "POST", upload, 201, { files: files("2.0.0") }, "two");
  const id = one.template.id;
  const first = await rows.stamp(id, "one");
  const replacement = (await rows.list()).find((row) => row.workspace === "two");
  const stamp = rows.stamp.bind(rows);
  const remove = rows.remove.bind(rows);
  t.mock.method(rows, "stamp", async (name, scope) => {
    const row = await stamp(name, scope);
    calls.push(["stamp", name, scope, row?.sha]);
    return row;
  });
  t.mock.method(rows, "remove", async (name, scope, condition) => {
    calls.push(["remove", name, scope, condition]);
    // Stand in for a second process that has just stored the other version.
    const { id, source, sha, publisher, files } = replacement;
    await rows.put({ id, source, sha, publisher, files }, "one");
    return remove(name, scope, condition);
  });
  const result = await read("stale", "DELETE", path + "?sha=" + first.sha, 412, undefined, "one");
  assert.equal(result.error.code, "precondition_failed");
  assert.deepEqual(calls, [
    ["stamp", id, "one", one.template.sha],
    ["remove", id, "one", first],
    ["stamp", id, "one", two.template.sha],
  ]);
  assert.equal((await stamp(id, "one")).sha, two.template.sha);
  assert.equal((await stamp(id, "two")).sha, two.template.sha);
  await read("latest", "GET", path, 200, undefined, "two");
});
