// The benchmark kit (bench/): its synthetic home is the same for the same seed, parseHome totals each session to the
// known answer the generator wrote, on this thread and on the read pool, and the driver says so (and fails when it is
// not so). Small sizes: this is the kit's smoke test, not a timing.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { makeHome } from "../bench/home.mjs";
import { tempHome } from "./fixtures.mjs";

const run = promisify(execFile);
const pkg = fileURLToPath(new URL("..", import.meta.url));
const entry = join(pkg, "dist", "index.js");
/** Every file under `dir`, by its path relative to it, with its bytes' sha256. */
async function tree(dir) {
  const files = await readdir(dir, { recursive: true, withFileTypes: true });
  const out = {};
  for (const f of files.filter((f) => f.isFile()).sort((a, b) => join(a.parentPath, a.name).localeCompare(join(b.parentPath, b.name)))) {
    const file = join(f.parentPath, f.name);
    out[relative(dir, file)] = createHash("sha256").update(await readFile(file)).digest("hex");
  }
  return out;
}
const SMALL = { sessions: 40, median: 6 * 1024, longLines: 0.02, resumed: 0.5, subagents: 0.4, compressed: 0.5 };

test("the same seed makes the same home and the same known answers; another seed another", async (t) => {
  const dir = await tempHome(t);
  const a = await makeHome(join(dir, "a"), { ...SMALL, seed: 7 });
  const b = await makeHome(join(dir, "b"), { ...SMALL, seed: 7 });
  const c = await makeHome(join(dir, "c"), { ...SMALL, seed: 8 });
  assert.deepEqual(a, b);
  const [ta, tb, tc] = await Promise.all(["a", "b", "c"].map((name) => tree(join(dir, name))));
  assert.deepEqual(ta, tb, "the same files, byte for byte");
  assert.ok(Object.keys(ta).some((file) => file.endsWith(".jsonl.zst")), "a compressed rollout");
  assert.notDeepEqual(ta, tc);
  assert.notDeepEqual(a.answers, c.answers);
  assert.equal(a.answers.length, SMALL.sessions);
  assert.ok(a.answers.some((s) => s.source === "claude-code" && s.subagents > 0), "a session with subagents");
  assert.deepEqual(new Set(a.answers.map((s) => s.source)), new Set(["claude-code", "codex", "pi"]));
});

test("the driver times two arms against the known answers and exits 0 when every run equals them", async (t) => {
  const dir = await tempHome(t);
  const { stdout } = await run(process.execPath, [join(pkg, "bench", "run.mjs"), "--dir", dir, "--make", "--seed", "3", "--sessions", "40", "--median", "6k", "--arm", `one=${entry},threads=1`, "--arm", `pool=${entry},threads=2`, "--pairs", "1", "--json"]);
  const result = JSON.parse(stdout);
  assert.equal(result.sameTotals, true);
  assert.equal(result.sessionsDiffering, 0);
  assert.deepEqual(result.arms.map((a) => [a.arm, a.runs]), [["one", 1], ["pool", 1]]);
  assert.ok(result.arms.every((a) => a.wallMs > 0 && a.cpuMs > 0 && a.peakRssMb > 0));
});

test("a run whose totals differ from the known answers fails the driver", async (t) => {
  const dir = await tempHome(t);
  const args = [join(pkg, "bench", "run.mjs"), "--dir", dir, "--arm", `one=${entry},threads=1`, "--pairs", "1", "--json"];
  await run(process.execPath, [...args.slice(0, 3), "--make", "--sessions", "12", "--median", "4k", ...args.slice(3)]);
  const file = join(dir, "answers.json");
  const answers = JSON.parse(await readFile(file, "utf8"));
  answers[0].calls += 1;
  await writeFile(file, JSON.stringify(answers));
  const failed = await run(process.execPath, args).then(() => undefined, (error) => error);
  assert.ok(failed, "the driver exits non-zero");
  assert.equal(failed.code, 1);
  assert.equal(JSON.parse(failed.stdout).sessionsDiffering, 1);
});
