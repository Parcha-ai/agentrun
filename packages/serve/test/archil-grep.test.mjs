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
  // 2: a file ripgrep could not read (gone mid-walk under a running command, a name too long): what it found is kept.
  assert.deepEqual(grepAnswer(REQUEST, "./a\u00001:needle\n", "rg: ./gone.txt: No such file or directory (os error 2)\n\nrg-exit:2\n"), {
    matches: [{ file: "agents/a/runs/r/work/a", line: 1, text: "needle" }], stoppedReason: "completed",
  });
  assert.deepEqual(grepAnswer(REQUEST, "", "rg: ./locked.txt: Permission denied (os error 13)\n\nrg-exit:2\n"), { matches: [], stoppedReason: "completed" }, "files it could not read alone: a clean none");
  // 2 with any line not a file's own error: not a clean answer, matches or none.
  assert.equal(grepAnswer(REQUEST, "", "rg: unrecognized flag --bogus\n\nrg-exit:2\n").stoppedReason, "incomplete", "another ripgrep's flags: not 'no matches' on every grep");
  assert.equal(grepAnswer(REQUEST, "", "rg: .: No such file or directory (os error 2)\n\nrg-exit:2\n").stoppedReason, "incomplete", "the start gone");
  assert.equal(grepAnswer(REQUEST, "./a\u00001:needle\n", "rg: ./a.txt: Permission denied (os error 13)\nsomething else\n\nrg-exit:2\n").stoppedReason, "incomplete");
  assert.equal(grepAnswer(REQUEST, "", "\nrg-exit:2\n").stoppedReason, "incomplete", "2 with nothing said");
  assert.equal(grepAnswer(REQUEST, "", "rg-exit:4\n").stoppedReason, "incomplete", "the path not gone into: not there, or not under the root");
  // What the command's shell says for ripgrep's stderr `err` (bytes): "rg-cut" first when it keeps only the end.
  const said = (err, code = 2) => {
    const bytes = Buffer.from(err, "utf8");
    return `${bytes.length > 2048 ? "rg-cut\n" : ""}${bytes.subarray(-2048).toString("utf8")}\nrg-exit:${code}\n`;
  };
  const full = "rg: ./f.txt: Permission denied (os error 13)\n";
  assert.equal(grepAnswer(REQUEST, "", said(full.repeat(60))).stoppedReason, "completed", "a cut tail of files' errors: its cut first line is a file's");
  assert.equal(grepAnswer(REQUEST, "", said(full.repeat(2))).stoppedReason, "completed");
  // One file's error longer than the tail (a path over PATH_MAX): the tail is that line's end alone, and it is a file's.
  const long = `rg: ./${"d/".repeat(2150)}f.txt: File name too long (os error 36)\n`;
  assert.equal(grepAnswer(REQUEST, "", said(long)).stoppedReason, "completed", "a cut file line alone: a search that ran");
  // The same with a path of multibyte names: 2048 bytes are fewer than 2048 characters, so only the shell can say it cut.
  const wide = `rg: ./${"日本/".repeat(700)}f.txt: File name too long (os error 36)\n`;
  assert.ok(Buffer.from(wide).subarray(-2048).toString("utf8").length < 2048);
  assert.equal(grepAnswer(REQUEST, "", said(wide)).stoppedReason, "completed", "a cut line of multibyte names: still a file's");
  // A cut first line whose end is not a file's error's: not clean, whatever follows.
  assert.equal(grepAnswer(REQUEST, "", said(`${"x".repeat(3000)} not a file line\n${full}`)).stoppedReason, "incomplete");
  // Exactly 2048 bytes is all of it, uncut: every line is read whole, the first too.
  const whole = "rg: ./x.txt: Permission denied (os error 13)\n".repeat(40);
  const lineOf = (n) => `rg: ./${"y".repeat(n)}: denied (os error 13)\n`;
  const exact = whole + lineOf(2048 - whole.length - lineOf(0).length);
  assert.equal(Buffer.from(exact).length, 2048);
  assert.equal(grepAnswer(REQUEST, "", said(exact)).stoppedReason, "completed");
  assert.equal(grepAnswer(REQUEST, "", said(`rg: .: No such file or directory (os error 2)\n${whole}`.slice(0, 2048))).stoppedReason, "incomplete", "uncut, the first line is read whole: the start's error is not a file's");
  assert.equal(grepAnswer(REQUEST, "./a\u00001:needle\n", "").stoppedReason, "incomplete", "no status said: not taken as completed");
  assert.equal(grepAnswer(REQUEST, "./a\u00001:needle\n", "\nrg-exit:\n").stoppedReason, "incomplete", "a status that could not be read back");
  assert.equal(grepAnswer(REQUEST, "", "rg-exit:3\n").stoppedReason, "incomplete", "the mount was not there to go into");
  for (const refusal of ["rg: regex parse error:\n    (?<x\n    ^\nerror: unclosed group\n", "rg: error parsing glob '[a': unclosed character class\n", "rg: compiled regex exceeds size limit of 104857600\n"]) {
    assert.throws(() => grepAnswer(REQUEST, "", `${refusal}\nrg-exit:2\n`), (error) => {
      assert.equal(error.status, 400);
      assert.match(error.message, /^ripgrep refused it: rg: /);
      return true;
    });
  }
  // A file's own error line names it after "rg: ./": a file named like a refusal is still a file's error, and the
  // status the shell said last is the one read; a status line before it is not a file's error, so not clean.
  assert.equal(grepAnswer(REQUEST, "./a\u00001:needle\n", "rg: ./regex parse error: Permission denied (os error 13)\n\nrg-exit:2\n").stoppedReason, "completed");
  assert.equal(grepAnswer(REQUEST, "./a\u00001:needle\n", "rg: ./regex parse error: Permission denied (os error 13)\nrg-exit:0\n\nrg-exit:2\n").stoppedReason, "incomplete");
  // A path with an empty, "." or ".." segment (ripgrep never prints one; a name with a line break could make one up) is dropped.
  assert.deepEqual(grepAnswer(REQUEST, "./x\u00001:a\n./x/../../evil/f.txt\u00001:needle\n./a//b\u00001:needle\n./a/./b\u00001:needle\n../up\u00001:needle\n", "rg-exit:0\n").matches.map((m) => m.file), ["agents/a/runs/r/work/x"]);
});

test("archil grep: the command searches ./<within> in the mounted root, quotes the pattern and globs, leaves out names with a line break, cuts its lines and bounds stderr", () => {
  assert.ok(grepCommand(REQUEST).includes(`'--' '.' 2>"$t/err"`), "no within: the whole mount");
  for (const within of ["..", "a/../b", "a//b", "./a", "a/", "a\nb", "a\0b"]) assert.throws(() => grepCommand({ ...REQUEST, within }), /not a plain relative path/, within);
  assert.ok(grepCommand({ ...REQUEST, within: "-rf" }).includes("cd -P -- './-rf' "), "a name starting with - is a path, never an option");
  assert.ok(!grepCommand(REQUEST).includes("pwd -P"), "no path: the mount's root itself");
  const command = grepCommand({ ...REQUEST, within: "sub dir/x", pattern: "it's $(x) `y`", globs: ["*.md", "!a'b"], recursive: false });
  assert.match(command, /^t=\$\(mktemp -d 2>\/dev\/null\) \|\| \{ echo rg-exit:3 >&2; exit 0; \}\n/, "a folder of this call's own for ripgrep's stderr and status");
  assert.ok(!command.includes("/tmp/"), "no fixed name two searches could share");
  assert.ok(command.includes(`\ncd '/mnt/archil/${GREP_MOUNT}' || `), "the mount's path, quoted");
  assert.ok(command.includes(`'-e' 'it'\\''s $(x) \`y\`' '--' '.' `), command);
  assert.ok(command.includes(`\nroot=$(pwd -P) && cd -P -- './sub dir/x' 2>/dev/null || { echo rg-exit:4 >&2; exit 0; }\ncase "$(pwd -P)/" in "$root"/*) ;; *) echo rg-exit:4 >&2; exit 0 ;; esac\n`), "the path gone into, and held under the root");
  assert.ok(command.includes(`'-g' '*.md' '-g' '!a'\\''b' '-g' '!*\n*'`), "the caller's globs, then the line-break names left out, last");
  assert.ok(command.includes("'--max-depth' '1'"), "not recursive: the folder's own files");
  assert.ok(command.includes("'--hidden' '--no-ignore'"), "every file of the folder");
  assert.ok(!command.includes("'-L'") && !command.includes("--follow"), "links are never followed");
  assert.ok(command.includes("timeout -s KILL 5 "));
  assert.ok(command.includes("| cut -b 1-4096 | head -n 4\n"), command);
  assert.ok(command.includes(`\n[ $(wc -c < "$t/err") -gt 2048 ] && echo rg-cut >&2\ntail -c 2048 "$t/err" >&2`), "ripgrep's stderr, its end alone, said cut by the shell when it is");
  assert.ok(command.endsWith(`echo "rg-exit:$(cat "$t/code" 2>/dev/null)" >&2`), "the status, last");
});

test("archil-disk grep: one exec that mounts the run's root alone, read-only (no queue), searches within it, and never calls Archil's grep endpoint", async () => {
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
    const answer = await disk.grep({ directory: "agents/a/runs/r/work", within: "sub", pattern: "needle", recursive: true, maxResults: 5, maxDurationSeconds: 3, globs: ["*.txt"] });
    assert.deepEqual(answer, { matches: [{ file: "agents/a/runs/r/work/sub/a.txt", line: 2, text: "needle" }], stoppedReason: "completed" }, "ripgrep's ./a.txt, under the path gone into");
    const execs = seen.filter((call) => call.url === "/api/exec");
    assert.equal(execs.length, 1);
    const body = JSON.parse(execs[0].body);
    assert.deepEqual(Object.keys(body.disks), [GREP_MOUNT], "one mount");
    assert.equal(body.disks[GREP_MOUNT].subdirectory, "agents/a/runs/r/work", "the root, not the path searched");
    assert.ok(body.command.includes("cd -P -- './sub' "), "the path searched, inside the container");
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
    // A folder whose name holds a line break and "..": its line would split into a made-up path.
    mkdirSync(join(folder, "x\n.."));
    writeFileSync(join(folder, "x\n..", "f.txt"), "needle made up\n");
    // One file ripgrep cannot read: it says so and exits 2, and what it found elsewhere is kept.
    writeFileSync(join(folder, "locked.txt"), "needle locked\n", { mode: 0o000 });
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
    const one = run({ ...request, pattern: "secret", maxResults: 1, globs: ["!locked.txt"] });
    assert.deepEqual(one, { matches: [], stoppedReason: "completed" }, "nothing through a link, and no max_results from it");
    assert.equal(run({ ...request, maxResults: 1 }).stoppedReason, "max_results");
    assert.deepEqual(run({ ...request, maxResults: 4 }).stoppedReason, "completed", "the four real matches fit: no line-break name took a line");
    assert.deepEqual(run({ ...request, pattern: "absent" }), { matches: [], stoppedReason: "completed" }, "no match, and a file it could not read (skipped): a clean none");
    assert.throws(() => run({ ...request, pattern: "\\w{100000}" }), (error) => error.status === 400 && /size limit/.test(error.message), "a regex over ripgrep's size limit is refused, not 'no matches'");
    assert.equal(run({ ...request, within: "gone" }).stoppedReason, "incomplete", "a path not there: not a clean none");
    assert.deepEqual(run({ ...request, within: "dir-link" }), { matches: [], stoppedReason: "incomplete" }, "a link out as the path: nothing searched");
    mkdirSync(join(folder, "sub", "deeper"));
    writeFileSync(join(folder, "sub", "deeper", "d.txt"), "needle deeper\n");
    symlinkSync("deeper", join(folder, "sub", "own-dir-link"));
    assert.deepEqual(run({ ...request, within: "sub/own-dir-link" }).matches.map((m) => m.text), ["needle deeper"], "a link to a folder of the run's own is its own");
    assert.deepEqual(run({ ...request, within: "sub/deeper" }).matches.map((m) => m.file), [`${request.directory}/sub/deeper/d.txt`], "a path's matches are named from the root");
    assert.deepEqual(run({ ...request, within: "sub" }).matches.map((m) => m.file).sort(), [`${request.directory}/sub/deeper/d.txt`, `${request.directory}/sub/in.txt`], "within: that folder alone, its paths from the root, a link in it not walked");
    assert.deepEqual(run({ ...request, recursive: false, globs: ["*.txt"] }).matches.map((m) => m.file.slice(request.directory.length + 1)).sort(), ["ignored.txt", "own.txt"]);
    assert.throws(() => run({ ...request, pattern: "(unclosed" }), (error) => error.status === 400);
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});
