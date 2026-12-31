// A sleeping run whose folder was moved aside, a link in its place: the runner that takes it next, for its wake or for a
// person's message, reads and writes nothing through the link, and the run says so.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { runFolder } from "../dist/workspace/paths.js";
import { serverStoreOnTarget } from "./store-target.mjs";
import { follow, scratch, serve, withEnv } from "./support.mjs";
import { fakeClock } from "./trigger-support.mjs";
import { asleep, FAUX_WAKE, ON, read, setIn } from "./run-wake-tool-support.mjs";

for (const [what, place] of [["the run's folder", (folder) => folder], ["the folder above it", dirname]]) {
  for (const how of ["its wake", "a message"]) {
    test(`a run opened by ${how} on another runner follows no link in place of ${what}`, { timeout: 180_000 }, async (t) => {
      const dir = await scratch(t);
      const data = join(dir, "agents");
      withEnv(t, ON);
      await serverStoreOnTarget();
      const options = { data, faux: FAUX_WAKE, childRuns: {} };
      const first = await serve(t, { ...options, triggerClock: fakeClock(new Date().toISOString()) });
      const run = await asleep(first.api, "sleeper", [setIn()]);
      await first.stop();

      const other = join(dir, "other");
      mkdirSync(join(other, "work"), { recursive: true, mode: 0o750 });
      writeFileSync(join(other, "work", "theirs.txt"), "theirs", { mode: 0o640 });
      const at = place(runFolder(data, "sleeper", run));
      assert.ok(existsSync(at));
      renameSync(at, `${at}.aside`);
      symlinkSync(at.endsWith("work") ? join(other, "work") : other, at);
      const state = () => [readdirSync(other), readdirSync(join(other, "work")), readFileSync(join(other, "work", "theirs.txt"), "utf8"), ...[other, join(other, "work"), join(other, "work", "theirs.txt")].map((one) => { const { mode, uid, gid, mtimeMs } = statSync(one); return [mode, uid, gid, mtimeMs]; })];
      const before = state();

      const later = how === "its wake" ? Date.now() + 75_000 : Date.now();
      const second = await serve(t, { ...options, triggerClock: fakeClock(new Date(later).toISOString()) });
      if (how === "a message") assert.ok((await second.api("POST", `/runs/${run}/messages`, { content: "Go on." })).status < 300);
      await follow(second.api, run, ["failed"], { deadlineMs: 60_000 });
      const ended = await read(second.api, run);
      assert.match(JSON.stringify(ended.error), /link/);
      assert.doesNotMatch(JSON.stringify(ended), new RegExp(dir), "no path of the server's");
      const files = await second.api("GET", `/runs/${run}/files`);
      assert.doesNotMatch(JSON.stringify(files.body), /theirs/);
      assert.deepEqual(state(), before);
      await second.api("DELETE", `/runs/${run}`);
      assert.deepEqual(state(), before);
    });
  }
}
