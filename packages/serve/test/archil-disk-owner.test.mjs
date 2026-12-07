// Every object the server writes on an Archil disk is the tool user's (uid and gid 2510), as everything a mount's
// commands write is: Archil's S3 gateway makes a new object, and any folder it has to make above it, root's (0:0)
// unless the write carries `x-archil-uid` / `x-archil-gid` (a live probe: a PUT with both made the file and its new
// parents 2510:2510; one without made 0:0, and an overwrite without them turned a 2510 file into 0:0). A mount then
// had to chown the tree before the tool user could write to it, one stat per entry over the network. The seam
// (archil-disk.ts) is tested against a loopback S3 endpoint that records each request's headers, never Archil.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { ARCHIL_TOOL_UID } from "@parcha/agentrun-computer";
import { archilDisk, archilWorkspace } from "../dist/workspace/index.js";

const DISK = "dsk-0000000000000002";
const ROOT = "agents/acme-0123456789abcdef/workspace";
const MiB = 1024 * 1024;

/** A loopback S3 endpoint and control plane for DISK that takes every write and records its method, query and the
 *  `x-archil-*` headers it carried. */
async function s3(t) {
  const seen = [];
  let uploads = 0;
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const url = new URL(request.url, "http://loopback");
      const xml = (status, value) => { response.writeHead(status, { "content-type": "application/xml" }); response.end(value); };
      if (request.method === "GET" && url.pathname === `/api/disks/${DISK}`) {
        response.writeHead(200, { "content-type": "application/json" });
        return response.end(JSON.stringify({ success: true, data: { id: DISK, name: "dev", organization: "o", status: "ready", provider: "aws", region: "aws-us-east-1", createdAt: "2026-12-03T00:00:00Z" } }));
      }
      if (request.method === "GET" && (url.pathname === `/${DISK}` || url.pathname === `/${DISK}/`)) {
        seen.push({ what: "GET", key: "", archil: {} });
        return xml(200, `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${DISK}</Name><Prefix></Prefix><KeyCount>0</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated></ListBucketResult>`);
      }
      if (!url.pathname.startsWith(`/${DISK}/`)) { response.writeHead(404); return response.end(); }
      const key = url.pathname.slice(DISK.length + 2).split("/").map(decodeURIComponent).join("/");
      const query = Object.fromEntries(url.searchParams);
      const archil = Object.fromEntries(Object.entries(request.headers).filter(([name]) => name.startsWith("x-archil-")));
      const what = "uploads" in query ? "create upload" : query.uploadId !== undefined ? (request.method === "PUT" ? "part" : request.method === "POST" ? "complete" : "abort") : query.append !== undefined ? "append" : request.method;
      seen.push({ what, key, archil });
      if (request.method === "GET") return xml(200, `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${DISK}</Name><Prefix>${query.prefix ?? ""}</Prefix><KeyCount>0</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated></ListBucketResult>`);
      if (what === "create upload") return xml(200, `<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult><Bucket>${DISK}</Bucket><Key>${key}</Key><UploadId>up-${++uploads}</UploadId></InitiateMultipartUploadResult>`);
      if (what === "part") { response.writeHead(200, { etag: `"part-${query.partNumber}"` }); return response.end(); }
      if (what === "complete") return xml(200, `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUploadResult><Bucket>${DISK}</Bucket><Key>${key}</Key><ETag>"whole"</ETag></CompleteMultipartUploadResult>`);
      response.writeHead(200, { etag: '"one"' });
      response.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { disk: archilDisk({ disk: DISK, region: "aws-us-east-1", key: async () => "loopback-dummy", baseUrl: base, s3BaseUrl: `${base}/` }), seen };
}

const TOOL = { "x-archil-uid": String(ARCHIL_TOOL_UID), "x-archil-gid": String(ARCHIL_TOOL_UID) };

test("archil-disk: every write that can make an object (put, conditional create, multipart create, append) carries the tool user's uid and gid, and no mode", async (t) => {
  assert.equal(ARCHIL_TOOL_UID, 2510);
  const { disk, seen } = await s3(t);
  await disk.putObject(`${ROOT}/a/put.txt`, Buffer.from("one"));
  await disk.putObject(`${ROOT}/folder/`, new Uint8Array(0));
  assert.equal(await disk.createObject(`${ROOT}/b/new.txt`, Buffer.from("two")), true);
  assert.equal(await disk.createObject(`${ROOT}/c/big.bin`, Buffer.alloc(16 * MiB + 1, 0x61)), true);
  await disk.appendObject(`${ROOT}/d/log.txt`, Buffer.from("three"));
  const uploadId = await disk.createUpload(`${ROOT}/e/upload.bin`);
  await disk.completeUpload(`${ROOT}/e/upload.bin`, uploadId, [await disk.uploadPart(`${ROOT}/e/upload.bin`, uploadId, 1, Buffer.from("four"))]);
  const makes = seen.filter(({ what }) => what === "PUT" || what === "append" || what === "create upload");
  assert.deepEqual(makes.map(({ what, key }) => [what, key.slice(ROOT.length + 1)]), [
    ["PUT", "a/put.txt"], ["PUT", "folder/"], ["PUT", "b/new.txt"], ["create upload", "c/big.bin"], ["append", "d/log.txt"], ["create upload", "e/upload.bin"],
  ]);
  for (const { what, key, archil } of makes) assert.deepEqual(archil, TOOL, `${what} ${key}: the tool user's, mode left to the gateway`);
});

test("archil workspace: its root marker, a file and a folder all go out as the tool user's: no write that can make an object leaves without the owner", async (t) => {
  const { disk, seen } = await s3(t);
  const ws = archilWorkspace(disk, ROOT);
  await ws.ensureRoot();
  await ws.write("notes/a.txt", "one");
  await ws.mkdir("empty");
  const writes = seen.filter(({ what }) => what !== "GET" && what !== "part" && what !== "complete" && what !== "abort" && what !== "DELETE");
  assert.ok(writes.some(({ key }) => key === `${ROOT}/`), `the root marker was written: ${JSON.stringify(writes.map(({ key }) => key))}`);
  assert.ok(writes.length >= 3, JSON.stringify(writes));
  for (const { what, key, archil } of writes) assert.deepEqual(archil, TOOL, `${what} ${key}`);
});
