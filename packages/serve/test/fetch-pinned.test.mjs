/** docker/fetch-pinned.sh, the one way the image's build downloads a pinned file: run here against a local server, with a
 *  stand-in curl first on PATH that takes the loopback address over http and hands everything else to the real one, and a
 *  stand-in sleep that notes each pause instead of waiting. The script itself holds no switch for either. */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { scratch } from "./support.mjs";

const SCRIPT = fileURLToPath(new URL("../docker/fetch-pinned.sh", import.meta.url));
const RIGHT = "the file as it is pinned\n";
const WRONG = "an error page, complete and wrong\n";
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

const SHIM = `#!/bin/sh
printf '%s\\n' "$*" >> "$CURL_LOG"
n=$#
while [ "$n" -gt 0 ]; do
  a=$1; shift
  case $a in =https) a="=http" ;; https://127.0.0.1:*) a="http://\${a#https://}" ;; esac
  set -- "$@" "$a"; n=$((n - 1))
done
exec "$REAL_CURL" "$@"
`;

// The script runs in a Linux image, which has sha256sum. A host without it (stock macOS) gets this one on the test's PATH.
const HOST_SUMS = spawnSync("sh", ["-c", "command -v sha256sum"]).status === 0;
const SUM = `#!/bin/sh
exec "$NODE" -e 'const hash = require("node:crypto").createHash("sha256"); process.stdin.on("data", (part) => hash.update(part)).on("end", () => console.log(hash.digest("hex") + "  -"))'
`;

const answer = (body) => (res) => res.writeHead(200).end(body);
const unavailable = (res) => res.writeHead(503).end("try later\n");
/** A part of the body it announced, then the connection dropped. */
const dropped = (res) => { res.writeHead(200, { "content-length": RIGHT.length }); res.write(RIGHT.slice(0, 5), () => res.socket.destroy()); };

/** Runs the script for one file against a server that answers in the order given, its last answer from then on. */
async function fetchPinned(t, answers, { want = sha256(RIGHT), args, standIn = true, scheme = "https" } = {}) {
  const dir = await scratch(t);
  let requests = 0;
  const server = createServer((req, res) => answers[Math.min(requests++, answers.length - 1)](res));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = `${scheme}://127.0.0.1:${server.address().port}/file.tar.xz`;
  const out = join(dir, "file.tar.xz");
  const bin = join(dir, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "sleep"), '#!/bin/sh\necho "$1" >> "$SLEEP_LOG"\n');
  if (standIn) await writeFile(join(bin, "curl"), SHIM);
  if (!HOST_SUMS) await writeFile(join(bin, "sha256sum"), SUM);
  for (const name of ["sleep", ...(standIn ? ["curl"] : []), ...(HOST_SUMS ? [] : ["sha256sum"])]) await chmod(join(bin, name), 0o755);
  const env = {
    PATH: `${bin}:${process.env.PATH}`, NO_PROXY: "127.0.0.1", CURL_LOG: join(dir, "curl.log"), SLEEP_LOG: join(dir, "sleep.log"), NODE: process.execPath,
    REAL_CURL: execFileSync("sh", ["-c", "command -v curl"], { encoding: "utf8" }).trim(),
  };
  const child = spawn("sh", [SCRIPT, ...(args ? args(url, out, want) : [url, out, want])], { env, stdio: ["ignore", "pipe", "pipe"] });
  let words = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { words += chunk; });
  const code = await new Promise((resolve) => child.on("close", resolve));
  const lines = async (name) => (await readFile(join(dir, name), "utf8").catch(() => "")).split("\n").filter(Boolean);
  return { code, words, url, out, requests, pauses: (await lines("sleep.log")).map(Number), curls: await lines("curl.log") };
}

test("wrong bytes once, then the right ones: the file is fetched again and kept", async (t) => {
  const got = await fetchPinned(t, [answer(WRONG), answer(RIGHT)]);
  assert.equal(got.code, 0, got.words);
  assert.equal(got.requests, 2);
  assert.equal(await readFile(got.out, "utf8"), RIGHT);
  for (const curl of got.curls) {
    assert.match(curl, /--proto =https --proto-redir =https /, "https alone, also after a redirect");
    assert.match(curl, /--connect-timeout \d+ --max-time \d+ /, "a limit on each try");
  }
});

test("wrong bytes each time: five tries with a growing pause, then it fails, keeps no file and says both sums and the size", async (t) => {
  const got = await fetchPinned(t, [answer(WRONG)]);
  assert.notEqual(got.code, 0);
  assert.equal(got.requests, 5);
  assert.equal(existsSync(got.out), false, "no file left");
  const last = got.words.trim().split("\n").at(-1);
  for (const part of [got.url, sha256(RIGHT), sha256(WRONG), `${WRONG.length} bytes`]) assert.ok(last.includes(part), `the last words say ${part}: ${last}`);
  assert.equal(got.pauses.length, 4, "a pause between tries, none after the last");
  assert.ok(got.pauses.every((pause, i) => i === 0 || pause > got.pauses[i - 1]), `growing: ${got.pauses}`);
});

test("a dropped connection and a 503, then the right file: it succeeds", async (t) => {
  const got = await fetchPinned(t, [dropped, unavailable, answer(RIGHT)]);
  assert.equal(got.code, 0, got.words);
  assert.equal(got.requests, 3);
  assert.equal(await readFile(got.out, "utf8"), RIGHT);
});

test("a connection dropped each time leaves no part of the file", async (t) => {
  const got = await fetchPinned(t, [dropped]);
  assert.notEqual(got.code, 0);
  assert.equal(got.requests, 5);
  assert.equal(existsSync(got.out), false);
});

test("without a sha256 it refuses and asks for nothing", async (t) => {
  for (const args of [(url, out) => [url, out], (url, out) => [url, out, ""], (url, out) => [url, out, "abc123"], (url, out, want) => [url, out, want.replace(/./, "g")]]) {
    const got = await fetchPinned(t, [answer(RIGHT)], { args });
    assert.notEqual(got.code, 0, got.words);
    assert.match(got.words, /sha256/, "and says what it lacks");
    assert.equal(got.requests, 0);
    assert.equal(existsSync(got.out), false);
  }
});

test("an http address is refused by curl itself", async (t) => {
  const got = await fetchPinned(t, [answer(RIGHT)], { standIn: false, scheme: "http" });
  assert.notEqual(got.code, 0);
  assert.match(got.words, /disabled/, got.words);
  assert.equal(got.requests, 0);
  assert.equal(existsSync(got.out), false);
});

test("the image's build downloads through the script alone, copied by itself into each stage that runs it, and no copy of it reaches the runtime", async () => {
  const dockerfile = await readFile(new URL("../docker/Dockerfile", import.meta.url), "utf8");
  // Instructions, comments out and continuation lines joined.
  const code = dockerfile.replace(/^[ \t]*#.*\n/gm, "").replace(/\\\n/g, " ");
  assert.doesNotMatch(code, /^ADD\b.*https?:\/\//m, "no ADD of an address");
  assert.doesNotMatch(code.replace(/apt-get install [^\n]*?>\/dev\/null/g, ""), /\b(curl|wget)\b/, "no curl outside the script");
  const copy = "COPY packages/serve/docker/fetch-pinned.sh /usr/local/sbin/fetch-pinned.sh\n";
  const users = code.split(/^FROM /m).slice(1).filter((stage) => stage.includes("sh /usr/local/sbin/fetch-pinned.sh "));
  assert.deepEqual(users.map((stage) => /^.* AS (\S+)/.exec(stage)?.[1]), ["node", "android", "adb", "docker", "ffmpeg"]);
  for (const stage of users) {
    assert.ok(stage.indexOf(copy) >= 0 && stage.indexOf(copy) < stage.indexOf("sh /usr/local/sbin/fetch-pinned.sh "), "the one file, before it runs");
    assert.match(stage, /apt-get install [^\n]*? ca-certificates curl\b/, "with curl to run");
  }
  assert.equal(code.match(/sh \/usr\/local\/sbin\/fetch-pinned\.sh /g).length, 8, "npm, two Android zips, platform-tools, Docker's client (its architecture's), FFmpeg, x264 and zlib, one call each");
  assert.match(code, /^COPY packages\/serve\/docker packages\/serve\/docker\nRUN rm packages\/serve\/docker\/fetch-pinned\.sh$/m, "the layout takes the docker folder without it");
});
