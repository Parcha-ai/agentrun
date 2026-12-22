// A Mode 2 run whose revision has skills, and whose computer mounts the run's folder from its Archil disk, lays its skills
// before the mount. A computer's FUSE mount of the folder takes Archil's write delegation, and while it holds, Archil
// refuses every write to the folder over its file API (409 OperationAborted: "another client holds a write delegation").
// The run's Workspace at the claim writes over that file API, so a lay after the mount is refused, the Workspace retries
// the 409 for its queue time, and the run fails ("mkdir .agents/skills: ... 409"). Both spec builders, pi's
// (adapterRunSpecFromLaunch) and the CLI harnesses' (cliRunSpecFromLaunch), are built here over the Archil fake, whose
// `delegate` stands in for the mount's delegation, taken by the run's sandbox (made at its first tool call that uses it)
// and let go at its release:
//   - the claim lays the revision's skills, and the build writes nothing the delegation refuses;
//   - a second claim (epoch 2) of the same run, its folder already holding the skills (one edited by the run since),
//     writes back the edited file alone, before the new mount takes the delegation, and the folder is the revision's.
//   - a computer the first claim kept is taken back where the folder's skills are right, and let go before the lay where
//     they are not (kept-folder.ts), so no write waits on its mount;
//   - a learning run reads its seed from the store's learning rows and writes nothing of it to the disk: no write is
//     refused, nothing goes under .learning/, the disk sees no learning call, and the spec says what it handed the run
//     (learningLaid).
// On the old order (the lay after computerForClaim) the first test's build fails with the disk's 409, after the
// Workspace's 60 s queue.
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { cliRunSpecFromLaunch } = await import("../dist/runner/cli-run-spec.js");
const { keptBefore, mayRefuseWrites } = await import("../dist/runner/kept-folder.js");
const { FakeArchilDisk } = await import("./fixtures/archil-fake.mjs");
const { firstToolCall, KEY, mode2Run, putsOf, RUN, SKILL, SKILL_KEY } = await import("./fixtures/mode2-mounted-run.mjs");
const { endKept, keptKeyOf, takeKept } = await import("../dist/workspace/computer-kept.js");

test("a kept computer may refuse the disk's writes unless its row says its folder is bound or synced", async () => {
  assert.deepEqual([undefined, {}, { folder: "archil" }, { folder: "sync" }, { folder: "bind" }].map(mayRefuseWrites), [true, true, true, false, false]);
  const unreadable = { get: async () => { throw new Error("the store is away"); } };
  assert.equal(await keptBefore(unreadable, { runId: "run-1", epoch: 2 }, 5), undefined);
  assert.equal(await keptBefore(unreadable, { runId: "run-1", epoch: 1 }, 5), undefined, "the first claim reads nothing");
});

test("a kept row is the run's only when it says the run's own start", async () => {
  const row = { provider: "e2b", kind: "sandbox", id: "c1", name: "c1", epoch: 1, until: Date.now() + 60_000 };
  const of = (kept, startedAt) => keptBefore({ get: async () => kept }, { runId: "run-1", epoch: 2 }, startedAt);
  assert.equal((await of({ ...row, started: 5 }, 5))?.id, "c1");
  assert.equal(await of({ ...row, started: 4 }, 5), undefined, "an earlier run of the same id");
  assert.equal(await of({ ...row, started: 5 }, undefined), undefined, "a start that cannot be read");
  assert.equal(await of(row, undefined), undefined, "neither says a start");
});

test("a claim's every mark of a kept row as ending is made under it, the one after a row that changed too", async () => {
  const row = { provider: "e2b", kind: "sandbox", id: "c1", name: "c1", epoch: 1, until: Date.now() + 60_000, started: 5 };
  const claim = { runId: "run-1", epoch: 2 };
  const under = [];
  const settings = {
    get: async () => ({ ...row, taking: 1 }),
    replaceIf: async (_key, _was, _value, given) => (under.push(given), under.length > 1),
  };
  await endKept(settings, "run-1", row, async () => {}, claim);
  assert.deepEqual(under.slice(0, 2), [claim, claim]);
});

for (const [name, harness, build] of [["pi's spec", undefined, adapterRunSpecFromLaunch], ["the CLI spec (opencode)", "opencode", cliRunSpecFromLaunch]]) {
  test(`${name} in Mode 2: a revision's skills are laid on the disk before the computer's mount takes the write delegation`, async (t) => {
    const disk = new FakeArchilDisk();
    const run = await mode2Run(t, { harness, disk });
    const { spec } = await run.claimNext(build);
    assert.equal(run.mounts.length, 0, "the claim mounted nothing: the sandbox starts at the run's first tool call that uses it");
    await firstToolCall(spec);
    assert.deepEqual(disk.refusedByDelegation, [], "no write to the run's folder was refused by the mount's delegation");
    assert.equal(Buffer.from(disk.files.get(SKILL_KEY) ?? []).toString("utf8"), SKILL, "the skill is on the disk");
    assert.equal(run.mounts.length, 1, "the computer mounted the run's folder once");
    const skillPut = disk.calls.findIndex((call) => call.op === "putObject" && call.key === SKILL_KEY);
    assert.ok(skillPut >= 0 && skillPut < run.mounts[0].at, `the skill was put before the mount (put at call ${skillPut}, the mount after call ${run.mounts[0].at})`);
  });

  test(`${name} in Mode 2: a second claim of the run (epoch 2) writes back the skill the run edited, alone and before the new mount`, async (t) => {
    const disk = new FakeArchilDisk();
    const run = await mode2Run(t, { harness, disk });
    // The first claim's lease lapses at once, and the first claim lets its computer go (its mount's delegation with it),
    // as a runner that lets a claim go does.
    const first = await run.claimNext(build, { leaseMs: 1 });
    assert.equal(first.claim.epoch, 1);
    await firstToolCall(first.spec);
    const firstPuts = putsOf(disk, `${KEY}/.agents/skills`).length;
    assert.ok(firstPuts > 0, "the first claim laid the skill");
    // The run's computer's edit of its skill, which the next claim writes back to the revision's.
    disk.files.set(SKILL_KEY, Buffer.from(`${SKILL}Edited by the run.\n`));
    await first.spec.release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = await run.claimNext(build);
    assert.equal(second.claim.epoch, 2, "the run is claimed again, at epoch 2");
    await firstToolCall(second.spec);
    assert.equal(run.mounts.length, 2, "each claim's computer mounted the run's folder");
    assert.deepEqual(disk.refusedByDelegation, [], "no write to the run's folder was refused by a mount's delegation");
    const puts = putsOf(disk, `${KEY}/.agents/skills`);
    assert.deepEqual(puts.slice(firstPuts).map((call) => call.key), [SKILL_KEY], "the second claim put the edited skill back, and nothing else");
    assert.ok(disk.calls.indexOf(puts.at(-1)) < run.mounts[1].at, "before the second claim's mount took the delegation");
    assert.equal(Buffer.from(disk.files.get(SKILL_KEY)).toString("utf8"), SKILL, "the revision's skill again");
  });

  // The computer kept at the first claim's park still mounts the folder, so the disk refuses every write over its file API.
  for (const parked of ["shutdown", "approval"]) {
    const PYCACHE = `${KEY}/.agents/skills/cite/scripts/__pycache__/a.cpython-312.pyc`;
    for (const [left, change, keeps] of [
      ["as they were laid", () => {}, true],
      ["with one edited", (disk) => disk.files.set(SKILL_KEY, Buffer.from("changed")), false],
      ["with a file its scripts made beside them", (disk) => disk.files.set(PYCACHE, Buffer.from("x")), false],
    ]) {
      test(`${name} in Mode 2: a computer kept at a park (${parked}) with the run's skills ${left} is ${keeps ? "taken back" : "let go before the skills are laid again"}`, async (t) => {
        const disk = new FakeArchilDisk();
        const run = await mode2Run(t, { harness, disk });
        const first = await run.claimNext(build, { leaseMs: 5_000, run: { incarnation: "inc-a" } });
        await firstToolCall(first.spec);
        change(disk);
        await first.spec.release({ parked });
        assert.equal(run.mounts[0].releasedAt, undefined, "the park kept the computer, its mount with it");
        run.time.skewMs += 6_000;
        const second = await run.claimNext(build, { run: { incarnation: "inc-b" } });
        assert.equal(second.claim.epoch, 2);
        await firstToolCall(second.spec);
        assert.deepEqual(disk.refusedByDelegation, [], "no write was refused by the kept computer's mount, so none waited for it");
        assert.equal(Buffer.from(disk.files.get(SKILL_KEY)).toString("utf8"), SKILL, "the revision's skill");
        assert.equal(disk.files.has(PYCACHE), false, "nothing beside it");
        assert.equal(run.mounts.length, keeps ? 1 : 2, keeps ? "the same computer" : "a new computer");
        if (!keeps) assert.ok(run.mounts[0].releasedAt !== undefined, "the kept one was ended");
        await second.spec.release();
        assert.deepEqual([...run.control.users?.values?.() ?? []], [], "no mount credential stands after the run's release");
      });
    }
  }

  // A synced folder refuses no write of the disk's, so the claim keeps the computer; its copy of the folder comes back over
  // the disk, so the skills are laid again through it.
  for (const parked of ["shutdown", "approval"]) {
    test(`${name} in Mode 2: a synced folder's computer kept at a park (${parked}) is taken back when the run changed a skill, with what runs on it, and holds the revision's skill again`, async (t) => {
      const disk = new FakeArchilDisk();
      const run = await mode2Run(t, { harness, disk, synced: true });
      const first = await run.claimNext(build, { leaseMs: 5_000, run: { incarnation: "inc-a" } });
      await firstToolCall(first.spec);
      const inBox = join(run.scratch, ".agents/skills/cite/SKILL.md");
      writeFileSync(inBox, "Edited in the computer.\n");
      await first.spec.release({ parked });
      assert.equal(Buffer.from(disk.files.get(SKILL_KEY)).toString("utf8"), "Edited in the computer.\n", "the park kept the edit on the disk");
      run.time.skewMs += 6_000;
      const second = await run.claimNext(build, { run: { incarnation: "inc-b" } });
      await firstToolCall(second.spec);
      assert.equal(run.mounts.length, 1, "the same computer");
      assert.equal(run.mounts[0].releasedAt, undefined, "never ended, so what runs on it still does");
      assert.equal(readFileSync(inBox, "utf8"), SKILL, "the revision's skill in the computer");
      assert.equal(Buffer.from(disk.files.get(SKILL_KEY)).toString("utf8"), SKILL, "and on the disk");
    });
  }

  // The claim's inputs were placed before any computer of the run held its folder; a kept one still holds it.
  for (const [what, extra, gone] of [
    ["its message file", {}, [`${KEY}/inputs/message.md`]],
    ["its uploaded files' folder", { uploads: { "notes.txt": "uploaded\n" } }, [`${KEY}/inputs/message.md`, `${KEY}/inputs/notes.txt`, `${KEY}/inputs`]],
  ]) {
    test(`${name} in Mode 2: a run that removed ${what} is claimed again after a shutdown, on the computer kept`, async (t) => {
      const disk = new FakeArchilDisk();
      const run = await mode2Run(t, { harness, disk, ...extra });
      const first = await run.claimNext(build, { leaseMs: 5_000, run: { incarnation: "inc-a" } });
      await firstToolCall(first.spec);
      for (const key of gone) assert.ok(disk.files.has(key) || disk.dirs.has(key), `the first claim placed ${key}`);
      for (const key of gone) { disk.files.delete(key); disk.dirs.delete(key); }
      await first.spec.release({ parked: "shutdown" });
      run.time.skewMs += 6_000;
      const second = await run.claimNext(build, { run: { incarnation: "inc-b" } });
      await firstToolCall(second.spec);
      assert.deepEqual(disk.refusedByDelegation, [], "nothing was written under the kept computer's mount");
      assert.equal(run.mounts.length, 1, "the same computer");
      assert.equal(run.mounts[0].releasedAt, undefined, "never ended");
    });
  }

  // A claim that must write lets the kept computer go; one the run has moved past deletes nothing.
  const SEEN = `${KEY}/.agents/skills/cite/SKILL.md`;
  const keptAndStale = async (t) => {
    const disk = new FakeArchilDisk();
    const run = await mode2Run(t, { harness, disk });
    const first = await run.claimNext(build, { leaseMs: 5_000, run: { incarnation: "inc-a" } });
    await firstToolCall(first.spec);
    disk.files.set(SEEN, Buffer.from("Edited by the run.\n"));
    await first.spec.release({ parked: "shutdown" });
    run.time.skewMs += 6_000;
    const { settings, runs } = run.deps.store;
    const row = () => settings.get(keptKeyOf(RUN));
    return { disk, run, settings, runs, row };
  };
  for (const [what, before, moved] of [
    ["the next claim marked it taking", undefined, "taking"],
    ["the next claim has not taken it yet", undefined, undefined],
    ["it already reads ending", "ending", undefined],
  ]) {
    test(`${name} in Mode 2: a claim that lost the run after it read the kept row deletes nothing: ${what}`, async (t) => {
      const { disk, run, settings, runs, row } = await keptAndStale(t);
      if (before) await settings.put(keptKeyOf(RUN), { ...(await row()), ending: true });
      const real = run.deps.computerForClaim;
      let left;
      // The run moves on between the claim's read of the row and its first write of it.
      run.deps.computerForClaim = (launch, store, given) => {
        if (!given.turnedOff || left) return real(launch, store, given);
        const get = async (key) => {
          const read = await store.settings.get(key);
          if (key === keptKeyOf(RUN) && !left) {
            left = read;
            run.time.skewMs += 120_000;
            const [next] = await runs.claimMany("runner-b", 1, { leaseMs: 5_000 });
            assert.equal(next.epoch, 3);
            if (moved) left = await takeKept(settings, RUN, read, next.epoch, next);
          }
          return read;
        };
        const over = (target, name, value) => new Proxy(target, { get: (of, asked) => (asked === name ? value : Reflect.get(of, asked)) });
        return real(launch, over(store, "settings", over(store.settings, "get", get)), given);
      };
      await assert.rejects(run.claimNext(build, { run: { incarnation: "inc-b" } }), /is no longer the run's/);
      assert.deepEqual(await row(), left, "the row is as the run's claim left it");
      assert.equal(run.mounts[0].releasedAt, undefined, "nothing was deleted");
      if (before || moved) return;
      run.deps.computerForClaim = real;
      disk.files.set(SEEN, Buffer.from(SKILL));
      run.time.skewMs += 6_000;
      const next = await run.claimNext(build, { run: { incarnation: "inc-c" } });
      await firstToolCall(next.spec);
      assert.equal(run.mounts.length, 1, "the next claim takes the computer back");
      assert.equal(run.mounts[0].releasedAt, undefined);
    });
  }
  for (const state of ["taking", "ending"]) {
    test(`${name} in Mode 2: the run's own claim still lets go of a computer a crashed claim left ${state}`, async (t) => {
      const { disk, run, settings, runs, row } = await keptAndStale(t);
      const [crashed] = await runs.claimMany("runner-a", 1, { leaseMs: 1 });
      await settings.put(keptKeyOf(RUN), { ...(await row()), ...(state === "taking" ? { taking: crashed.epoch } : { ending: true }) });
      run.time.skewMs += 6_000;
      await run.claimNext(build, { run: { incarnation: "inc-c" } });
      assert.ok(run.mounts[0].releasedAt !== undefined, "the computer was let go");
      assert.deepEqual(disk.refusedByDelegation, []);
      assert.equal(Buffer.from(disk.files.get(SEEN)).toString("utf8"), SKILL, "and the skill written");
    });
  }

  // A row an earlier run of the same id left says nothing about this run's inputs.
  test(`${name} in Mode 2: a kept row of an earlier run of the id does not stop the claim placing its inputs`, async (t) => {
    const disk = new FakeArchilDisk();
    const run = await mode2Run(t, { harness, disk });
    const first = await run.claimNext(build, { leaseMs: 1 });
    await first.spec.release();
    const message = `${KEY}/inputs/message.md`;
    assert.ok(disk.files.delete(message), "the first claim placed the message");
    const { startedAt } = await run.deps.store.runs.get(RUN);
    await run.deps.store.settings.put(keptKeyOf(RUN), { provider: "e2b", kind: "sandbox", id: "old", name: "old", epoch: 1, until: Date.now() + 60_000, folder: "archil", started: startedAt - 1 });
    run.time.skewMs += 6_000;
    await run.claimNext(build);
    assert.ok(disk.files.has(message), "placed again");
  });

  // A template eval's case files, written at each claim where they are missing.
  const CASE = "case/data.csv";
  const evalFakes = () => ({ files: { [CASE]: "a,b\n" } });
  const parkedRun = async (t, { synced = false, removed }) => {
    const disk = new FakeArchilDisk();
    const run = await mode2Run(t, { harness, disk, synced, deps: { evalFakes } });
    const first = await run.claimNext(build, { leaseMs: 5_000, run: { incarnation: "inc-a" } });
    await firstToolCall(first.spec);
    assert.ok(disk.files.has(`${KEY}/${CASE}`), "the first claim wrote the case's file");
    if (removed && synced) rmSync(join(run.scratch, CASE));
    else if (removed) disk.files.delete(`${KEY}/${CASE}`);
    await first.spec.release({ parked: "shutdown" });
    run.time.skewMs += 6_000;
    const second = await run.claimNext(build, { run: { incarnation: "inc-b" } });
    await firstToolCall(second.spec);
    assert.deepEqual(disk.refusedByDelegation, [], "no write was refused by the kept computer's mount");
    assert.equal(Buffer.from(disk.files.get(`${KEY}/${CASE}`) ?? []).toString("utf8"), "a,b\n", "the case's file is on the disk");
    return run;
  };
  test(`${name} in Mode 2: an eval run whose case files are unchanged takes its kept computer back`, async (t) => {
    const run = await parkedRun(t, { removed: false });
    assert.equal(run.mounts.length, 1, "the same computer");
    assert.equal(run.mounts[0].releasedAt, undefined, "never ended");
  });
  test(`${name} in Mode 2: an eval run that removed a case file lets its kept computer go and writes the file`, async (t) => {
    const run = await parkedRun(t, { removed: true });
    assert.equal(run.mounts.length, 2, "a new computer");
    assert.ok(run.mounts[0].releasedAt !== undefined, "the kept one was ended");
  });
  test(`${name} in Mode 2: an eval run on a synced folder that removed a case file has it again, in the computer and on the disk`, async (t) => {
    const run = await parkedRun(t, { synced: true, removed: true });
    assert.equal(run.mounts.length, 1, "the same computer");
    assert.equal(readFileSync(join(run.scratch, CASE), "utf8"), "a,b\n");
  });

  test(`${name} in Mode 2: a learning run reads its seed from the store and writes none of it to the disk`, async (t) => {
    const disk = new FakeArchilDisk();
    const run = await mode2Run(t, { harness, disk, learns: true });
    const { spec } = await run.claimNext(build);
    await firstToolCall(spec);
    assert.deepEqual(disk.refusedByDelegation, [], "no write to the run's folder was refused by the mount's delegation");
    assert.deepEqual(spec.learningLaid, { workflows: [] }, "the spec says what the claim handed the run: no learned workflow");
    assert.deepEqual(putsOf(disk, `${KEY}/.learning`), [], "nothing of the seed is put in the run's folder");
    assert.deepEqual(disk.calls.filter((call) => /(^|\/)\.?learning(\/|$)/.test(call.key ?? "")), [], "the disk sees no learning call: the seed is in the store");
    assert.equal(run.mounts.length, 1, "the computer mounted the run's folder once");
  });
}
