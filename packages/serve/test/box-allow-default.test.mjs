// The default box network list (box-settings.ts DEFAULT_BOX_ALLOW) through the real egress proxy: the hosts the 1Password
// CLI needs are reached, a name that only looks like one is refused before any lookup, and an operator's list is theirs.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startEgressProxy } from "../../computer/dist/docker/egress-proxy.js";
import { boxAllowOf, DEFAULT_BOX_ALLOW } from "../dist/box-settings.js";

const OP_HOSTS = ["cache.agilebits.com", "*.1password.com", "*.1password.eu", "*.1password.ca"];

test("the default list holds the package registries, GitHub and 1Password's hosts, and a server's own list is used as it is", () => {
  assert.deepEqual([...boxAllowOf({})], ["pypi.org", "files.pythonhosted.org", "registry.npmjs.org", "registry.yarnpkg.com", "github.com", "codeload.github.com", "api.github.com", ...OP_HOSTS]);
  assert.deepEqual(boxAllowOf({ AGENTRUN_BOX_ALLOW: "pypi.org" }), ["pypi.org"], "nothing is added to an operator's list");
  assert.equal(boxAllowOf({ AGENTRUN_BOX_ALLOW: "none" }), "none");
});

test("under the default list the 1Password CLI's download and account hosts are reached over HTTPS, and look-alike names are refused before any lookup", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "box-allow-"));
  const origin = createServer((socket) => socket.on("error", () => {})).listen(0, "127.0.0.1");
  await once(origin, "listening");
  const lookups = [];
  const socketPath = join(dir, "egress.sock");
  const proxy = await startEgressProxy({
    socketPath,
    maxTunnels: 8,
    maxConnections: 64,
    allow: [...DEFAULT_BOX_ALLOW],
    log: () => {},
    lookup: (name, _options, callback) => {
      lookups.push(name);
      callback(null, [{ address: "93.184.215.14", family: 4 }]);
    },
    dial: () => connect(origin.address().port, "127.0.0.1"),
  });
  t.after(async () => {
    await proxy.close();
    origin.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const status = async (host, port = 443) => {
    const socket = connect(socketPath);
    socket.on("error", () => {});
    socket.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`);
    const [answer] = await once(socket, "data");
    socket.destroy();
    return Number(/^HTTP\/1\.1 (\d+)/.exec(answer.toString("latin1"))?.[1]);
  };
  const reached = ["cache.agilebits.com", "my.1password.com", "acme.1password.com", "my.1password.eu", "my.1password.ca"];
  for (const host of reached) assert.equal(await status(host), 200, host);
  assert.deepEqual(lookups, reached);
  for (const host of ["agilebits.com", "x.cache.agilebits.com", "1password.com", "evil1password.com", "my.1password.com.example.com", "my.1password.example.com"]) assert.equal(await status(host), 403, host);
  assert.equal(await status("my.1password.com", 22), 403, "ports 80 and 443 alone");
  assert.deepEqual(lookups, reached, "a refused name is never looked up");
});
