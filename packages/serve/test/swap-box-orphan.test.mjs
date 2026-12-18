// The swap box (fixtures/swap-box.mjs) runs detached, in its own process group, and its test stops it. A test process that
// dies first never does: the box then spun its watch loop at a full core for days. It now goes by itself once its parent
// is gone, and at its deadline whatever happens.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { stop, swapping } from "./fixtures/swap-box.mjs";

const FIXTURE = new URL("./fixtures/swap-box.mjs", import.meta.url).href;
// Running, and not dead awaiting its reaping (a zombie, state Z): a container with no init to reap the orphan still shows
// it, as box-loop.test.mjs reads it.
const alive = (pid) => {
  try {
    return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ")[0] !== "Z";
  } catch (error) {
    if (error.code !== "ENOENT" || existsSync("/proc/self")) return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};
/** Whether `pid` is gone within `ms`. */
async function goneWithin(pid, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!alive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return !alive(pid);
}
async function ready(work, name) {
  const end = Date.now() + 20_000;
  while (!(await readdir(work)).includes(`${name}.ready`)) {
    if (Date.now() > end) throw new Error(`${name} never watched its folder`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("a swap box whose parent is killed goes within seconds, in its watch loop and after its swap", async (t) => {
  const work = await mkdtemp(join(tmpdir(), "swap-box-"));
  t.after(() => rm(work, { recursive: true, force: true }));
  for (const swapped of [false, true]) {
    // A parent that starts the box as the test does and says its pid, then is killed as a test process can be.
    const parent = spawn(process.execPath, ["--input-type=module", "-e", `
      const { swapping } = await import(${JSON.stringify(FIXTURE)});
      const [work, name] = process.argv.slice(1);
      const box = swapping(work, name, "elsewhere", { files: 5 });
      process.stdout.write(String(box.pid) + "\\n");
      setInterval(() => {}, 1000);`, work, `sub-${swapped}`], { stdio: ["ignore", "pipe", "inherit"] });
    const pid = Number(await new Promise((resolve, reject) => {
      parent.stdout.once("data", (chunk) => resolve(String(chunk).trim()));
      parent.once("error", reject);
    }));
    assert.ok(pid > 0, "the parent said its box's pid");
    try {
      await ready(work, `sub-${swapped}`);
      // After the swap the box idles: it must still notice its parent go.
      if (swapped) {
        await rm(join(work, `sub-${swapped}`, "keep-0"));
        const end = Date.now() + 10_000;
        while (!(await readdir(work)).includes(`sub-${swapped}.d`)) {
          if (Date.now() > end) throw new Error("the box never swapped");
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
      parent.kill("SIGKILL");
      assert.ok(await goneWithin(pid, 5_000), `the box ${swapped ? "after its swap" : "in its watch loop"} went once its parent was killed`);
    } finally {
      stop({ pid });
      parent.kill("SIGKILL");
    }
  }
});

test("a swap box goes at its deadline while its parent lives on", async (t) => {
  const work = await mkdtemp(join(tmpdir(), "swap-box-"));
  t.after(() => rm(work, { recursive: true, force: true }));
  const box = swapping(work, "sub", "elsewhere", { files: 5, lifeMs: 1_000 });
  try {
    await ready(work, "sub");
    assert.ok(await goneWithin(box.pid, 5_000), "the box went at its deadline");
  } finally {
    stop(box);
  }
});
