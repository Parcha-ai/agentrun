// The disk's grep as ripgrep in an exec that mounts the folder searched alone, read-only (workspace/archil-grep.ts,
// archil-disk.ts grep). Archil's own grep endpoint follows a link to a file from the disk's root, so a run's link to
// another folder's file was searched and counted as the run's own: no answer, stop reason or count may come from it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GREP_MOUNT, grepAnswer, grepCommand } from "../dist/workspace/archil-grep.js";
import { archilDisk } from "../dist/workspace/index.js";

const REQUEST = { directory: "agents/a/runs/r/work", pattern: "needle", recursive: true, maxResults: 3, maxDurationSeconds: 5, fileMax: 8 * 1024 * 1024 };

test("archil grep: ripgrep's lines are read as matches under the folder; its exit status and the line count are the stop reason", () => {
  const answer = grepAnswer(REQUEST, "./a.txt\u00002:needle a\r\n./sub/b:c.md\u000010:x: needle\n", "rg-exit:0\n");
  assert.deepEqual(answer, {
    matches: [{ file: "agents/a/runs/r/work/a.txt", line: 2, text: "needle a" }, { file: "agents/a/runs/r/work/sub/b:c.md", line: 10, text: "x: needle" }],
    stoppedReason: "completed",
  });
  assert.deepEqual(grepAnswer(REQUEST, "", "rg-exit:1\n"), { matches: [], stoppedReason: "completed" }, "1: nothing matched");
  const four = ["a", "b", "c", "d"].map((name) => `./${name}\u00001:needle`).join("\n");
  assert.deepEqual(grepAnswer(REQUEST, four, "rg-exit:141\n"), {
    matches: ["a", "b", "c"].map((name) => ({ file: `agents/a/runs/r/work/${name}`, line: 1, text: "needle" })), stoppedReason: "max_results",
  }, "one line more than maxResults: max_results, the first maxResults");
  assert.equal(grepAnswer(REQUEST, "./a\u00001:needle\n", "rg-exit:137\n").stoppedReason, "deadline", "killed by timeout -s KILL");
  assert.equal(grepAnswer(REQUEST, "./a\u00001:needle\n", "rg: ./x: Permission denied (os error 13)\nrg-exit:2\n").stoppedReason, "incomplete");
  assert.equal(grepAnswer(REQUEST, "./a\u00001:needle\n", "").stoppedReason, "incomplete", "no status said: not taken as completed");
  assert.throws(() => grepAnswer(REQUEST, "", "rg: regex parse error:\n    (?<x\n    ^\nerror: unclosed group\nrg-exit:2\n"), (error) => {
    assert.equal(error.status, 400);
    assert.match(error.message, /ripgrep refused the pattern: rg: regex parse error/);
    return true;
  });
});

test("archil grep: the command mounts nothing itself, searches `.` in the folder's mount, quotes the pattern and globs, and cuts its lines", () => {
  const command = grepCommand({ ...REQUEST, pattern: "it's $(x) `y`", globs: ["*.md", "!a'b"], recursive: false });
  assert.match(command, new RegExp(`^cd /mnt/archil/${GREP_MOUNT} \\|\\| `));
  assert.ok(command.includes(`'-e' 'it'\\''s $(x) \`y\`' '--' '.'`), command);
  assert.ok(command.includes(`'-g' '*.md' '-g' '!a'\\''b'`), command);
  assert.ok(command.includes("'--max-depth' '1'"), "not recursive: the folder's own files");
  assert.ok(command.includes("'--hidden' '--no-ignore'"), "every file of the folder");
  assert.ok(!command.includes("'-L'") && !command.includes("--follow"), "links are never followed");
  assert.ok(command.includes("timeout -s KILL 5 "));
  assert.ok(command.endsWith("| cut -b 1-4096 | head -n 4"), command);
});

test("archil-disk grep: one exec that mounts the folder searched alone, read-only (no queue), and never Archil's grep endpoint", async () => {
  const seen = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const json = (value) => { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify(value)); };
      if (request.url === "/") { response.writeHead(404); return response.end(); }
      seen.push({ method: request.method, url: request.url, body: Buffer.concat(chunks).toString("utf8") });
      if (request.url === "/api/disks/dsk-0000000000000001") {
        return json({ success: true, data: { id: "dsk-0000000000000001", name: "d", organization: "o", status: "ready", provider: "aws", region: "aws-us-east-1", createdAt: "2026-11-08T00:00:00Z" } });
      }
      if (request.method === "POST" && request.url === "/api/exec") {
        return json({ success: true, data: { exitCode: 0, stdout: "./a.txt\u00002:needle\n", stderr: "rg-exit:0\n", timing: { totalMs: 1 } } });
      }
      response.writeHead(404);
      response.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const disk = archilDisk({ disk: "dsk-0000000000000001", region: "aws-us-east-1", key: () => "loopback-dummy", baseUrl: base, s3BaseUrl: `${base}/` });
    const answer = await disk.grep({ directory: "agents/a/runs/r/work", pattern: "needle", recursive: true, maxResults: 5, maxDurationSeconds: 3, globs: ["*.txt"] });
    assert.deepEqual(answer, { matches: [{ file: "agents/a/runs/r/work/a.txt", line: 2, text: "needle" }], stoppedReason: "completed" });
    const execs = seen.filter((call) => call.url === "/api/exec");
    assert.equal(execs.length, 1);
    const body = JSON.parse(execs[0].body);
    assert.deepEqual(Object.keys(body.disks), [GREP_MOUNT], "one mount");
    assert.equal(body.disks[GREP_MOUNT].subdirectory, "agents/a/runs/r/work");
    assert.equal(body.disks[GREP_MOUNT].readOnly, true);
    assert.equal(body.disks[GREP_MOUNT].queueMs, undefined, "a read-only mount waits in no queue");
    assert.equal(body.imageId, undefined);
    assert.equal(body.baseImage, undefined, "Archil's default image, which has ripgrep");
    assert.deepEqual(seen.filter((call) => /grep/.test(call.url)), [], "Archil's grep endpoint is never called");
  } finally {
    server.close();
  }
});

const RG = spawnSync("rg", ["--version"], { encoding: "utf8" }).status === 0;

test("archil grep, with this machine's ripgrep: the folder's own files alone; a link to a file outside it, or inside, is not followed and not counted", { skip: RG ? false : "no ripgrep on this machine (Archil's exec image has it)" }, () => {
  const top = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "archil-grep-"));
  try {
    const folder = join(top, "work");
    const other = join(top, "other");
    mkdirSync(join(folder, "sub"), { recursive: true });
    mkdirSync(other);
    writeFileSync(join(other, "secret.txt"), "needle secret\n");
    writeFileSync(join(folder, "own.txt"), "needle own\r\n");
    writeFileSync(join(folder, ".hidden"), "needle hidden\n");
    writeFileSync(join(folder, ".gitignore"), "ignored.txt\n");
    writeFileSync(join(folder, "ignored.txt"), "needle ignored\n");
    writeFileSync(join(folder, "sub", "in.txt"), "a\nneedle in\n");
    writeFileSync(join(folder, "bin.dat"), Buffer.concat([Buffer.from("needle bin\n"), Buffer.from([0, 1, 2])]));
    writeFileSync(join(folder, "big.txt"), Buffer.concat([Buffer.from("needle big\n"), Buffer.alloc(2048, "x")]));
    symlinkSync(join(other, "secret.txt"), join(folder, "abs-link"));
    symlinkSync("../other/secret.txt", join(folder, "rel-link"));
    symlinkSync("own.txt", join(folder, "inner-link"));
    symlinkSync("../other", join(folder, "dir-link"));
    const run = (request) => {
      const line = grepCommand(request).replaceAll(`/mnt/archil/${GREP_MOUNT}`, folder);
      const done = spawnSync("/bin/sh", ["-c", line], { encoding: "utf8" });
      return grepAnswer(request, done.stdout, done.stderr);
    };
    const request = { directory: "agents/a/runs/r/work", pattern: "needle", recursive: true, maxResults: 50, maxDurationSeconds: 10, fileMax: 1024 };
    const all = run(request);
    assert.deepEqual(all.matches.map((m) => `${m.file.slice(request.directory.length + 1)}:${m.line}:${m.text}`).sort(), [
      ".hidden:1:needle hidden", "ignored.txt:1:needle ignored", "own.txt:1:needle own", "sub/in.txt:2:needle in",
    ], "hidden and ignored files searched; a binary file, one over fileMax and every link left out");
    assert.equal(all.stoppedReason, "completed");
    // The count: with the links' target a match, one match asked for, the answer's stop reason is the folder's own.
    const one = run({ ...request, pattern: "secret", maxResults: 1 });
    assert.deepEqual(one, { matches: [], stoppedReason: "completed" }, "nothing through a link, and no max_results from it");
    assert.equal(run({ ...request, maxResults: 1 }).stoppedReason, "max_results");
    assert.deepEqual(run({ ...request, recursive: false, globs: ["*.txt"] }).matches.map((m) => m.file.slice(request.directory.length + 1)).sort(), ["ignored.txt", "own.txt"]);
    assert.throws(() => run({ ...request, pattern: "(unclosed" }), (error) => error.status === 400);
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});
