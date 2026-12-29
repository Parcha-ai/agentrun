// Where a secret an exec is handed can be read (workspace/archil-exec.ts INLINE_STDIN_MAX). A small stdin (a token's
// header) rides in the exec's line, so it is in that line's process arguments while the exec runs. That is safe only
// because the line runs alone in a VM of its own: Archil's exec API boots or claims one VM per command, and takes a
// command and nothing else (no environment, no stdin), so the line is the one channel into the exec. Panes run in their
// own computers and share no process namespace with it. This test holds Archil's API types to that contract, so an
// SDK that changes it fails here. Where a region has no Archil exec, the same exec goes to a computer this claim
// started, through computerd, whose stdin is the process's own (workspace-attach.test.mjs: "stdin: true, never the
// bytes in its argv or environment").
import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const { execLine, INLINE_STDIN_MAX } = await import("../dist/workspace/archil-exec.js");

/** The API types the installed Archil SDK (`disk`) is built against: its sibling @archildata/api-types. */
function apiTypes() {
  let disk = fileURLToPath(import.meta.resolve("disk"));
  while (!existsSync(join(disk, "package.json"))) disk = dirname(disk);
  const types = readFileSync(join(realpathSync(disk), "..", "@archildata", "api-types", "index.d.ts"), "utf8");
  const at = types.indexOf("ExecDiskRequest: {");
  assert.ok(at >= 0, "Archil's API types name ExecDiskRequest");
  return types.slice(at, types.indexOf("\n        };", at));
}

test("Archil's exec runs one command in a VM of its own, and takes no environment or stdin: the line is its one channel", () => {
  const request = apiTypes();
  assert.match(request, /command: string;/);
  assert.match(request, /the command's VM/, "a VM per command");
  const fields = [...request.matchAll(/^ {12}([A-Za-z_]+)\??:/gm)].map((m) => m[1]).sort();
  assert.deepEqual(fields, ["baseImage", "command", "imageId", "memSizeMib", "network", "vcpuCount"], "no field shares a process, an environment or a stdin with anything else");
});

test("a small stdin is in the line alone: hex, decoded into the container's private folder, which every path removes", () => {
  const header = Buffer.from("Authorization: Basic eC1hY2Nlc3MtdG9rZW46Z2hzX1RFU1Q=\n");
  const job = { root: "agents/a/workspace", spill: "agents/a/workspace.exec-out", name: "x1", cwd: [], argv: ["cat"], env: { PATH: "/usr/bin:/bin" }, stdin: false, stdinBytes: header, timeoutMs: 1000, maxOutput: 10, queueMs: 0, tell: {} };
  const line = execLine(job, "MARK");
  assert.ok(line.includes(header.toString("hex")));
  assert.ok(!line.includes(header.toString().trim()), "never in plain text");
  assert.match(line, /d=\$\(mktemp -d/);
  assert.match(line, />"\$d\/in"/);
  assert.match(line, /<"\$d\/in"/);
  assert.ok(!/\.in'/.test(line), "no spill file is read");
  assert.match(line, /rm -rf -- "\$d"; exit 0; \}/, "a refusal removes the private folder");
  assert.deepEqual(line.split("\n").slice(-2), ['rm -rf -- "$d"', "exit 0"], "so does the end, which exits 0 whatever the removal did");
  assert.throws(() => execLine({ ...job, stdinBytes: Buffer.alloc(INLINE_STDIN_MAX + 1) }, "MARK"), /at most/);
});

test("every exec the server hands a GitHub token header marks its stdin secret, so no Workspace ever stages it on a disk", () => {
  const src = (name) => readFileSync(new URL(`../src/runner/${name}`, import.meta.url), "utf8");
  for (const [name, execs] of [["agent-repo.ts", 2], ["pr-checkout.ts", 2], ["repo-mirror.ts", 1]]) {
    const calls = src(name).split("\n").filter((line) => /stdin: Buffer\.from\(`\$\{(got\.)?header\}/.test(line));
    assert.equal(calls.length, execs, `${name}: its token execs found`);
    for (const line of calls) assert.match(line, /secretStdin: true/, `${name}: ${line.trim().slice(0, 80)}`);
  }
});
