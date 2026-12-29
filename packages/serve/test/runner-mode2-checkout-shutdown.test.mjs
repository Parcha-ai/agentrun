// A Mode 2 run with a checkout, stopped by its runner's shutdown and claimed again, through both spec builders over the
// Archil fake, its computer mounting the run's folder. A command run on the disk there is refused while the mount holds
// the folder (delegationHoldsExec). A pull request's checkout is removed at each release and fetched again by the next
// claim, so a shutdown lets its computer go; a repository's stays in the folder and is only read, and the computer is kept.
import assert from "node:assert/strict";
import { chmodSync, unlinkSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pullRepo } from "./fixtures/git-http.mjs";

const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { cliRunSpecFromLaunch } = await import("../dist/runner/cli-run-spec.js");
const { FakeArchilDisk } = await import("./fixtures/archil-fake.mjs");
const { firstToolCall, KEY, mode2Run } = await import("./fixtures/mode2-mounted-run.mjs");

const REPO = `${KEY}/repo/`;
const repoFiles = (disk) => new Map([...disk.files].filter(([key]) => key.startsWith(REPO)).map(([key, bytes]) => [key, Buffer.from(bytes).toString("base64")]));

/** A run with `checkout`, claimed, its computer made, `between` run on the disk, stopped by a shutdown, claimed again. */
async function shutDownAndClaimed(t, { harness, build, checkout, between = async () => {} }) {
  const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "checkout-shutdown-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { head } = pullRepo(join(dir, "gh"), "acme/widgets");
  const content = checkout === "repository"
    ? "Work on https://github.com/acme/widgets."
    : `Review it.\n\n<trigger-payload source="github" scheme="github" event="pull_request" action="opened" repo="acme/widgets" number="7" head_sha="${head}" untrusted>\n{}\n</trigger-payload>`;
  const launch = { input: { content }, ...(checkout === "repository" ? {} : { inputOrigin: { kind: "trigger", source: "github" } }) };
  const disk = new FakeArchilDisk();
  disk.delegationHoldsExec = true;
  const run = await mode2Run(t, { harness, disk, body: { checkout }, launch, deps: { githubWeb: `file://${join(dir, "gh")}` } });
  const first = await run.claimNext(build, { leaseMs: 5_000, run: { incarnation: "inc-a" } });
  assert.ok(disk.files.has(`${REPO}main.txt`), `the first claim checked it out: ${first.spec.session.system.join(" | ").slice(0, 600)}`);
  await between(disk);
  const before = repoFiles(disk);
  await firstToolCall(first.spec);
  await first.spec.release({ parked: "shutdown" });
  const atRelease = disk.execsRefused.length;
  run.time.skewMs += 6_000;
  const second = await run.claimNext(build, { leaseMs: 600_000, run: { incarnation: "inc-b" } });
  await firstToolCall(second.spec);
  assert.deepEqual(disk.refusedByDelegation, [], "no write was refused by a kept computer's mount");
  return { run, disk, before, atRelease, told: second.spec.session.system.join(" | ") };
}

for (const [name, harness, build] of [["pi's spec", undefined, adapterRunSpecFromLaunch], ["the CLI spec (opencode)", "opencode", cliRunSpecFromLaunch]]) {
  test(`${name} in Mode 2: a pull request's checkout is removed at a shutdown and there again at the next claim`, { timeout: 180_000 }, async (t) => {
    const { run, disk, told, atRelease } = await shutDownAndClaimed(t, { harness, build, checkout: "pull_request" });
    // The removal itself is tried while the mount still stands (the release removes the checkout before the computer);
    // the next claim's fetch, on a new computer, replaces what it left.
    assert.equal(disk.execsRefused.length, atRelease, "the next claim's fetch is refused nothing");
    assert.match(told, /is checked out in repo\//);
    assert.ok(disk.files.has(`${REPO}README.md`), "the checkout is there again");
    assert.equal(run.mounts.length, 2, "on a new computer: the checkout could not be made under the kept one's mount");
    assert.ok(run.mounts[0].releasedAt !== undefined, "the first was let go at the shutdown");
  });

  test(`${name} in Mode 2: a repository's checkout keeps its computer over a shutdown, its edit and local commit with it`, { timeout: 180_000 }, async (t) => {
    const work = async (disk) => {
      const done = await disk.exec({ mounts: { run: KEY }, command: "cd /mnt/archil/run/repo && echo work > done.txt && git add done.txt && git -c user.name=t -c user.email=t@example.com commit -qm work && echo edit >> main.txt" });
      assert.equal(done.exitCode, 0, done.stderr);
    };
    const { run, disk, before } = await shutDownAndClaimed(t, { harness, build, checkout: "repository", between: work });
    assert.ok(before.has(`${REPO}done.txt`), "the run's work is in repo/");
    assert.deepEqual(repoFiles(disk), before, "left as it was, the local commit with it");
    assert.equal(run.mounts.length, 1, "the same computer");
    assert.equal(run.mounts[0].releasedAt, undefined, "never ended");
  });
}

test("FakeArchilDisk.exec: a file removed between listing and reading counts as not there, while other read errors fail", async () => {
  const disk = new FakeArchilDisk();
  disk.dirs.add(KEY);
  let removed = false;
  disk.beforeAbsorbRead = (full, key) => {
    if (key === `${REPO}.git/objects/maintenance.lock`) {
      unlinkSync(full);
      removed = true;
    }
  };
  const ok = await disk.exec({
    mounts: { run: KEY },
    command: "mkdir -p /mnt/archil/run/repo/.git/objects && : > /mnt/archil/run/repo/.git/objects/maintenance.lock && echo kept > /mnt/archil/run/repo/done.txt",
  });
  assert.equal(ok.exitCode, 0, ok.stderr);
  assert.ok(removed, "maintenance.lock was listed and removed before it was read");
  assert.ok(!disk.files.has(`${REPO}.git/objects/maintenance.lock`), "the vanished file counts as not there");
  assert.equal(Buffer.from(disk.files.get(`${REPO}done.txt`)).toString("utf8"), "kept\n", "other files are still absorbed");

  disk.beforeAbsorbRead = (full, key) => {
    if (key === `${REPO}secret.txt`) {
      if (process.getuid?.() === 0) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
      chmodSync(full, 0o000);
    }
  };
  await assert.rejects(
    () => disk.exec({ mounts: { run: KEY }, command: "echo nope > /mnt/archil/run/repo/secret.txt" }),
    (err) => err?.code === (process.getuid?.() === 0 ? "EIO" : "EACCES"),
    "a non-ENOENT read error still fails exec",
  );
});
