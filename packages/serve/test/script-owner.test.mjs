// Which server runs a script, by its id, where several share a store (script-owner.ts), and a request passed on to it.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { ownAddress, passedOn, passTo, ScriptOwners } from "../dist/script-owner.js";

const KEY = Buffer.alloc(32, 7);
const A = { host: "10.0.0.1", port: 4111 };
const B = { host: "10.0.0.2", port: 4111 };

test("an id names its script's server to the others, while the script can run, and only under the key they share", () => {
  let now = 1_000;
  const clock = () => now;
  const [a, b, stranger] = [new ScriptOwners(KEY, () => A, clock), new ScriptOwners(KEY, () => B, clock), new ScriptOwners(Buffer.alloc(32, 8), () => B, clock)];
  const id = a.signed("scr_one", 5_000);
  assert.match(id, /^scr_one\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(b.ownerOf(id), A);
  assert.equal(a.ownerOf(id), undefined, "its own");
  assert.equal(stranger.ownerOf(id), undefined, "another key's");
  const forged = id.split(".");
  forged[1] = Buffer.from(JSON.stringify(["10.9.9.9", 80, 1e15])).toString("base64url");
  assert.equal(b.ownerOf(forged.join(".")), undefined, "another address under its signature");
  for (const other of ["", "scr_one", ".", "a.b.c"]) assert.equal(b.ownerOf(other), undefined, other);
  now += 15_000;
  assert.equal(b.ownerOf(id), undefined, "its script has had its time");
  assert.equal(new ScriptOwners(KEY, () => undefined).signed("scr_one", 1), undefined, "no address, no id");
});

test("a server's own address: the one it is bound to, else its IPv4 one, one in its runners' blocks first", () => {
  const v4 = (address, internal = false) => ({ address, family: "IPv4", internal });
  const interfaces = () => ({ lo: [v4("127.0.0.1", true)], eth0: [v4("192.168.1.5")], eth1: [v4("10.32.4.5")] });
  const any = { address: "::", port: 80 };
  assert.deepEqual(ownAddress({ address: "192.168.1.5", port: 80 }, [], interfaces), { host: "192.168.1.5", port: 80 });
  for (const address of ["127.0.0.1", "127.0.0.2", "::1"]) assert.equal(ownAddress({ address, port: 80 }, [], interfaces), undefined, `${address}: each other server's own`);
  assert.deepEqual(ownAddress(any, [], interfaces), { host: "192.168.1.5", port: 80 });
  assert.deepEqual(ownAddress(any, [{ base: (10 << 24) + (32 << 16), bits: 14 }], interfaces), { host: "10.32.4.5", port: 80 });
  assert.equal(ownAddress(any, [], () => ({ lo: [v4("127.0.0.1", true)] })), undefined);
  assert.equal(ownAddress(null), undefined);
});

/** A server of `handler`: its address. */
async function listening(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { host: "127.0.0.1", port: server.address().port };
}

test("a request is passed on as it came, marked so it is passed once, and its answer comes back", async (t) => {
  const seen = [];
  const owner = await listening(t, async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, workspace: req.headers["agentrun-workspace"], passed: passedOn(req), bytes: body.length });
    res.writeHead(409, { "content-type": "application/json", "x-said": "owner" }).end('{"no":1}');
  });
  const other = await listening(t, (req, res) => void passTo(owner, req, res));
  const headers = { authorization: "Bearer stand-in", "agentrun-workspace": "w" };
  const sized = await fetch(`http://127.0.0.1:${other.port}/v2/scripts/x/answers?a=1`, { method: "POST", headers, body: "y".repeat(300_000) });
  assert.deepEqual([sized.status, sized.headers.get("x-said"), await sized.text()], [409, "owner", '{"no":1}']);
  const streamed = await fetch(`http://127.0.0.1:${other.port}/v2/scripts/x`, { method: "DELETE", headers, body: new Blob(["z".repeat(10)]).stream(), duplex: "half" });
  await streamed.text();
  assert.deepEqual(seen, [
    { method: "POST", url: "/v2/scripts/x/answers?a=1", auth: "Bearer stand-in", workspace: "w", passed: true, bytes: 300_000 },
    { method: "DELETE", url: "/v2/scripts/x", auth: "Bearer stand-in", workspace: "w", passed: true, bytes: 10 },
  ]);
});

test("an owner that is gone is a 503 in words", async (t) => {
  let refused;
  const other = await listening(t, (req, res) => void passTo({ host: "127.0.0.1", port: 1 }, req, res).catch((error) => { refused = error; res.writeHead(503).end(); }));
  const answer = await fetch(`http://127.0.0.1:${other.port}/v2/scripts/x/answers`, { method: "POST", body: "y".repeat(100_000) });
  assert.equal(answer.status, 503);
  assert.deepEqual([refused.code, /did not answer/.test(refused.message)], ["unavailable", true], refused.message);
});
