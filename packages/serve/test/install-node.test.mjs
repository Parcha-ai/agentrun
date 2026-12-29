// The image's Node installer (docker/install-node.sh) against a stand-in for its two download hosts: a 503 that passes is
// tried again and the release still has to verify; a 503 that stays fails the build and names the address.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../docker/install-node.sh", import.meta.url));
const version = "1.2.3";
const tarball = `node-v${version}-linux-x64.tar.xz`;
const has = (tool) => (process.env.PATH ?? "").split(path.delimiter).some((dir) => dir && existsSync(path.join(dir, tool)));
const missing = ["curl", "gpg", "xz", "tar", "sha256sum"].filter((tool) => !has(tool));
const skip = process.platform !== "linux" ? "the installer runs in a Linux image" : missing.length ? `needs ${missing.join(", ")}` : false;

let root, signer, files;
before(() => {
  if (skip) return;
  // A short path: gpg's agent socket has to fit in it.
  root = mkdtempSync(path.join(tmpdir(), "in-"));
  const home = path.join(root, "g");
  mkdirSync(home, { mode: 0o700 });
  const env = { ...process.env, GNUPGHOME: home };
  const gpg = (...args) => execFileSync("gpg", ["--batch", "--yes", "--pinentry-mode", "loopback", "--passphrase", "", ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
  gpg("--quick-generate-key", "Stand-in releaser", "ed25519", "sign", "never");
  signer = /^fpr:+([0-9A-F]{40}):/m.exec(String(gpg("--list-keys", "--with-colons")))[1];
  const release = path.join(root, "r", `node-v${version}-linux-x64`, "bin");
  mkdirSync(release, { recursive: true });
  writeFileSync(path.join(release, "node"), `#!/bin/sh\necho v${version}\n`);
  chmodSync(path.join(release, "node"), 0o755);
  const at = (name) => path.join(root, name);
  execFileSync("tar", ["-cJf", at(tarball), "-C", path.join(root, "r"), `node-v${version}-linux-x64`]);
  writeFileSync(at("SHASUMS256.txt"), `${createHash("sha256").update(readFileSync(at(tarball))).digest("hex")}  ${tarball}\n`);
  gpg("--detach-sign", "-o", at("SHASUMS256.txt.sig"), at("SHASUMS256.txt"));
  gpg("--clearsign", "-o", at("SHASUMS256.txt.asc"), at("SHASUMS256.txt"));
  gpg("--armor", "--export", "-o", at("signer.asc"), signer);
  files = new Map([tarball, "SHASUMS256.txt", "SHASUMS256.txt.sig", "SHASUMS256.txt.asc"].map((name) => [`/nodejs.org/dist/v${version}/${name}`, readFileSync(at(name))]));
  files.set(`/raw.githubusercontent.com/nodejs/release-keys/keysha/keys/${signer}.asc`, readFileSync(at("signer.asc")));
  try { execFileSync("gpgconf", ["--kill", "gpg-agent"], { env, stdio: "ignore" }); } catch { /* it ends with its directory */ }
});
after(() => root && rmSync(root, { recursive: true, force: true }));

/** Runs the installer with `answer(address, nth)` choosing the status of each file's nth request; the real curl does the
 * asking, through a wrapper that sends both hosts to the stand-in and shortens the wait between tries. */
async function install(name, answer, serves = files) {
  const asked = new Map();
  const server = createServer((req, res) => {
    const nth = (asked.get(req.url) ?? 0) + 1;
    asked.set(req.url, nth);
    const status = serves.has(req.url) ? answer(req.url, nth) : 404;
    res.writeHead(status).end(status === 200 ? serves.get(req.url) : "try later");
  });
  await new Promise((resolve) => server.listen(0, "localhost", resolve));
  const bin = path.join(root, name);
  mkdirSync(bin);
  const real = execFileSync("sh", ["-c", "command -v curl"], { encoding: "utf8" }).trim();
  writeFileSync(path.join(bin, "curl"), `#!/bin/bash\nargs=()\nfor a in "$@"; do args+=("\${a/#https:\\/\\//http://localhost:${server.address().port}/}"); done\nexec ${real} --noproxy '*' "\${args[@]}" --retry-delay 1\n`);
  chmodSync(path.join(bin, "curl"), 0o755);
  const dest = path.join(root, `${name}-node`);
  try {
    const run = await new Promise((resolve) => {
      execFile("sh", [script, version, signer, "keysha", dest], { env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, TARGETARCH: "amd64" } },
        (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
    });
    return { ...run, asked, installed: existsSync(path.join(dest, "bin/node")) };
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

describe("the installer's downloads", { concurrency: true, skip }, () => {
  test("a download that answers 503 twice is asked again, and the verified release is installed", async () => {
    const slow = (url) => url.endsWith(tarball) || url.endsWith(`${signer}.asc`);
    const run = await install("passes", (url, nth) => (slow(url) && nth <= 2 ? 503 : 200));
    assert.equal(run.code, 0, run.stderr);
    assert.match(run.stdout, new RegExp(`Node v${version} \\(x64\\) verified against ${signer}`));
    assert.ok(run.installed);
    assert.deepEqual([...run.asked].map(([url, n]) => [slow(url), n]), [[true, 3], [false, 1], [false, 1], [false, 1], [true, 3]], "one file of each host came on its third request");
  });

  for (const [host, stays] of [["nodejs.org", tarball], ["raw.githubusercontent.com", ".asc"]]) {
    test(`a download from ${host} that stays at 503 fails the build and names its address`, async () => {
      const run = await install(host, (url) => (url.startsWith(`/${host}/`) && url.endsWith(stays) ? 503 : 200));
      assert.equal(run.code, 1);
      assert.match(run.stderr, new RegExp(`install-node: could not download https://${host.replaceAll(".", "\\.")}/`));
      assert.equal(run.installed, false, "nothing is installed");
    });
  }

  test("a tarball that is not the signed one still fails after a retry", async () => {
    const address = `/nodejs.org/dist/v${version}/${tarball}`;
    const run = await install("swapped", (url, nth) => (url === address && nth === 1 ? 503 : 200), new Map(files).set(address, Buffer.from("another file")));
    assert.equal(run.code, 1);
    assert.match(run.stderr, /does not match its signed checksum/);
    assert.equal(run.asked.get(address), 2);
    assert.equal(run.installed, false);
  });
});
