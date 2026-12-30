// The commands a claim's calls have running in its computer, as its runner ends them at its own close
// (workspace/open-commands.ts): which are ended, which are left alone, and within what time. The computer is a client
// whose processes live by themselves, as computerd's do.
import assert from "node:assert/strict";
import { test } from "node:test";
import { END_LEFT } from "@parcha/agentrun-computer";
import { COMMANDS_END_MS, openCommands, runnerCloseOf } from "../dist/workspace/open-commands.js";
import { RunnerClosing } from "../dist/workspace/index.js";

const tick = (ms = 1) => new Promise((resolve) => setTimeout(resolve, ms));

/** A computer's client. `sent`: every call that reached it, in order. `startMs`: how long a start takes. As the
 *  daemon's: one cancelled meanwhile is answered \`aborted\` at once and its program never runs, which \`late\` is told of;
 *  \`quick\`, its program runs before the cancel is there, and \`late\` is told its id.
 *  `deaf`: a KILL is answered and ends nothing. `mute`: no signal is ever answered. */
function computer({ startMs = 0, quick = false, deaf = false, mute = false } = {}) {
  const all = new Map();
  const sent = [];
  const runs = [];
  const ok = (value) => ({ ok: true, value });
  const end = (one, how) => { if (one.running) Object.assign(one, { running: false }, how); for (const wake of one.waiting.splice(0)) wake(); };
  const methods = {
    "process.start": ({ argv }, signal, late) => new Promise((resolve) => {
      let cancelled = false;
      const began = () => {
        const one = { id: `p${all.size + 1}`, pid: 40 + all.size, argv, running: true, exitCode: null, signal: null, startedAt: Date.now(), waiting: [] };
        all.set(one.id, one);
        return ok({ id: one.id, pid: one.pid });
      };
      if (!startMs) return resolve(began());
      setTimeout(() => {
        if (!cancelled) return resolve(began());
        if (!mute) late?.(quick ? began() : { ok: false, error: { code: "aborted", message: "process.start was cancelled" } });
      }, startMs);
      signal?.addEventListener("abort", () => {
        cancelled = true;
        sent.push("process.start cancelled");
        resolve({ ok: false, error: { code: "aborted", message: "process.start was aborted" } });
      }, { once: true });
    }),
    "process.signal": async ({ id, signal }) => {
      if (mute) return await new Promise(() => {});
      const one = all.get(id);
      if (signal === "KILL" && !deaf) setTimeout(() => end(one, { signal: "KILL" }), 2);
      return ok({});
    },
    "process.wait": async ({ id, timeoutMs }) => {
      const one = all.get(id);
      if (one.running) await Promise.race([new Promise((resolve) => one.waiting.push(resolve)), tick(timeoutMs)]);
      return ok({ running: one.running, exitCode: one.exitCode, signal: one.signal });
    },
    // Two to a page, as a long list is cut.
    "process.list": async ({ from = 0 }) => {
      if (mute) return await new Promise(() => {});
      const page = [...all.values()].slice(from, from + 2).map(({ id, pid, argv, running, exitCode, signal, startedAt }) => ({ id, pid, argv, argvClipped: false, pty: false, running, exitCode, signal, startedAt, endedAt: null }));
      return ok({ processes: page, truncated: all.size > from + 2, next: from + page.length });
    },
    "process.read": async ({ id }) => ok({ data: "", nextOffset: 0, dropped: 0, exited: !all.get(id).running, size: 0 }),
    "file.read": async () => ok({ data: "" }),
  };
  /** A run of its own, over when `runs[n].end` is called. As the daemon's: cancelled, it is answered `aborted` at once and
   *  ends 20 ms later, which `late` is told of; a `mute` one tells nothing. */
  const exec = ({ argv }, signal, late) => new Promise((resolve) => {
    sent.push("exec.run");
    const one = { argv, running: true, end: (answer) => { if (!one.running) return; one.running = false; resolve(answer); if (one.cancelled) late?.(answer); } };
    runs.push(one);
    signal?.addEventListener("abort", () => {
      one.cancelled = true;
      sent.push("exec.run cancelled");
      resolve({ ok: false, error: { code: "aborted", message: "exec.run was aborted" } });
      if (!mute) setTimeout(() => one.end({ ok: false, error: { code: "aborted", message: "exec.run was cancelled; the program and everything it started were ended" } }), 20);
    }, { once: true });
  });
  const client = {
    // As the real client: a call whose signal is aborted is refused before it is sent.
    async call(method, params, { signal, late } = {}) {
      if (signal?.aborted) return { ok: false, error: { code: "aborted", message: `${method} was aborted before it was sent` } };
      if (method === "exec.run") return await exec(params, signal, late);
      sent.push(params?.id ? `${method} ${params.id}${params.signal ? ` ${params.signal}` : ""}` : method);
      return await methods[method](params, signal, late);
    },
    close: async () => {},
  };
  return { client, all, sent, runs, ends: (id, exitCode) => end(all.get(id), { exitCode }) };
}

/** A claim whose runner closes at `close()` and loses its claim at `lose()`. */
function claim() {
  const [signal, gone] = [new AbortController(), new AbortController()];
  return { of: runnerCloseOf(signal.signal, gone.signal), signal: signal.signal, close: () => signal.abort(new RunnerClosing()), lose: () => { signal.abort(new Error("the claim was lost")); gone.abort(); }, over: () => gone.abort() };
}
const run = (client, command, more = {}, options) => client.call("process.start", { argv: ["/bin/sh", "-c", command], ...more }, options);
const machine = () => "c1";

test("a closing runner ends each command still running, sees it ended, and says so; one that ended before is not asked again", async () => {
  const one = computer(), held = claim(), commands = openCommands(one.client, machine, held.of);
  await run(commands.client, "sleep 60");
  await run(commands.client, "true");
  one.ends("p2", 0);
  assert.equal((await commands.client.call("process.wait", { id: "p2", timeoutMs: 1 })).value.running, false);
  held.close();
  const [cut, ...rest] = await commands.end();
  assert.deepEqual(rest, []);
  const { ranMs, at, ...what } = cut;
  assert.deepEqual(what, { id: "p1", on: "c1", pid: 40, argv: ["/bin/sh", "-c", "sleep 60"], ended: "stopped" });
  assert.ok(ranMs >= 0 && at <= Date.now() && at > Date.now() - 60_000);
  assert.equal(one.all.get("p1").running, false);
  assert.ok(!one.sent.includes("process.signal p2 KILL"));
});

test("a program started to live on is no command of the claim's: a stop leaves it running", async () => {
  const one = computer(), held = claim(), commands = openCommands(one.client, machine, held.of);
  await run(commands.client, "serve", { waitGroup: true, orphans: "keep" });
  await run(commands.client, "watch", { orphans: "keep" });
  held.close();
  assert.deepEqual(await commands.end(), []);
  assert.deepEqual([...one.all.values()].map(({ running }) => running), [true, true]);
  assert.deepEqual(one.sent, ["process.start", "process.start"]);
});

test("a program the computer's owner started is no command of the claim's, and the mark of it goes no further", async () => {
  const one = computer(), held = claim(), given = [];
  const commands = openCommands({ call: (method, params, options) => { given.push(options); return one.client.call(method, params, options); }, close: async () => {} }, machine, held.of);
  await run(commands.client, "serve", {}, { owners: true });
  held.close();
  assert.deepEqual(await commands.end(), []);
  assert.equal(one.all.get("p1").running, true);
  assert.ok(!Object.hasOwn(given[0], "owners"));
});

test("a claim that was lost sends the computer nothing, and one lost while its commands are being ended sends nothing more", async () => {
  const lost = computer(), gone = claim(), first = openCommands(lost.client, machine, gone.of);
  await run(first.client, "sleep 60");
  gone.lose();
  assert.deepEqual(await first.end(), []);
  assert.deepEqual(lost.sent, ["process.start"]);

  const one = computer({ deaf: true }), held = claim(), commands = openCommands(one.client, machine, held.of);
  await run(commands.client, "sleep 60");
  held.close();
  const ending = commands.end();
  await tick(20);
  held.over();
  const sent = [...one.sent];
  assert.deepEqual((await ending).map(({ id, ended }) => [id, ended]), [["p1", undefined]]);
  await tick(20);
  assert.deepEqual(one.sent, sent);
});

test("a person's stop, or an end that is no close of the runner's, is not this one's to act on", async () => {
  const one = computer(), stop = new AbortController(), commands = openCommands(one.client, machine, runnerCloseOf(stop.signal));
  await run(commands.client, "sleep 60");
  assert.deepEqual(await commands.end(), []);
  stop.abort(new Error("stopped by the person"));
  assert.deepEqual(await commands.end(), []);
  assert.deepEqual(one.sent, ["process.start"]);
});

test("another claim's command in the same computer is left alone, one it starts while this claim's are being ended too", async () => {
  const one = computer(), [held, next] = [claim(), claim()];
  const [mine, theirs] = [openCommands(one.client, machine, held.of), openCommands(one.client, machine, next.of)];
  await run(mine.client, "sleep 60");
  await run(theirs.client, "sleep 61");
  held.close();
  const ending = mine.end();
  await run(theirs.client, "sleep 62");
  assert.deepEqual((await ending).map(({ id }) => id), ["p1"]);
  assert.deepEqual([...one.all.values()].map(({ running }) => running), [false, true, true]);
});

test("nothing starts once the commands are being ended: a caller that starts another as soon as the first ends is refused", async () => {
  const one = computer(), held = claim(), commands = openCommands(one.client, machine, held.of);
  await run(commands.client, "sleep 60");
  const after = commands.client.call("process.wait", { id: "p1", timeoutMs: 5_000 }).then(() => run(commands.client, "sleep 61"));
  held.close();
  const cut = await commands.end();
  assert.deepEqual([(await after).error.code, (await commands.client.call("exec.run", { argv: ["true"] })).error.code], ["aborted", "aborted"]);
  assert.deepEqual([cut.length, one.all.size], [1, 1]);
  // Its files are still read and written: the last save comes after.
  assert.equal((await commands.client.call("file.read", { path: "a" })).ok, true);
});

test("a start not answered yet as its runner closes is cancelled: its program never runs, and nothing is waited for past that", async () => {
  const one = computer({ startMs: 30 }), held = claim(), commands = openCommands(one.client, machine, held.of);
  const [cut, uncut] = [run(commands.client, "sleep 60", {}, { signal: held.signal }), run(commands.client, "sleep 61")];
  await tick(5);
  held.close();
  const at = performance.now();
  assert.deepEqual(await commands.end(), []);
  assert.ok(performance.now() - at < 1_000);
  assert.deepEqual([(await cut).error.code, (await uncut).error.code], ["aborted", "aborted"]);
  assert.deepEqual([one.all.size, one.sent.filter((call) => call === "process.start cancelled").length], [0, 2]);
});

test("one whose program ran before the cancel was there is known all the same, and ended", async () => {
  const one = computer({ startMs: 30, quick: true }), held = claim(), commands = openCommands(one.client, machine, held.of);
  const started = run(commands.client, "sleep 60", {}, { signal: held.signal });
  await tick(5);
  held.close();
  assert.equal((await started).error.code, "aborted");
  assert.deepEqual((await commands.end()).map(({ id, ended }) => [id, ended]), [["p1", "stopped"]]);
});

for (const quick of [false, true]) {
  test(`a start its caller gives up (a person's stop, a tool's time limit) ${quick ? "whose program ran before the cancel was there is ended: nobody else knows its id" : "is cancelled in the computer, and its program never runs"}`, async () => {
    const one = computer({ startMs: 30, quick }), own = new AbortController(), commands = openCommands(one.client, machine, claim().of);
    const started = run(commands.client, "sleep 60", {}, { signal: own.signal });
    await tick(5);
    own.abort();
    assert.equal((await started).error.code, "aborted");
    await tick(60);
    assert.deepEqual([...one.all.values()].map(({ running }) => running), quick ? [false] : []);
    assert.deepEqual(one.sent, ["process.start", "process.start cancelled", ...(quick ? ["process.signal p1 KILL"] : [])]);
  });
}

test("a start given up as its claim is lost sends the computer nothing more, whatever it answers", async () => {
  const one = computer({ startMs: 30, quick: true }), held = claim(), commands = openCommands(one.client, machine, held.of);
  void run(commands.client, "sleep 60", {}, { signal: held.signal });
  await tick(5);
  held.lose();
  await tick(60);
  assert.deepEqual(one.sent, ["process.start", "process.start cancelled"]);
});

test("a command that ended by itself before the stop reached it is said so, with its exit code", async () => {
  const one = computer(), held = claim(), commands = openCommands(one.client, machine, held.of);
  await run(commands.client, "false");
  one.ends("p1", 3);
  held.close();
  assert.deepEqual((await commands.end()).map(({ ended, exitCode }) => [ended, exitCode]), [["itself", 3]]);
});

test("a command of a computer that was lost and replaced is not looked for in the new one, where its id is a stranger's", async () => {
  const one = computer(), held = claim();
  let on = "c1";
  const commands = openCommands(one.client, () => on, held.of);
  await run(commands.client, "sleep 60");
  on = "c2";
  await run(commands.client, "sleep 61");
  held.close();
  assert.deepEqual((await commands.end()).map(({ id }) => id), ["p2"]);
  assert.equal(one.all.get("p1").running, true);
});

for (const [how, options] of [["whose KILL ends nothing", { deaf: true }], ["that answers no signal", { mute: true }]]) {
  test(`a computer ${how}: every command is given up after one bound for all of them, none said ended, and a second ask waits for nothing`, async () => {
    const one = computer(options), held = claim(), commands = openCommands(one.client, machine, held.of, 200);
    for (const command of ["sleep 60", "sleep 61", "sleep 62"]) await run(commands.client, command);
    held.close();
    const at = performance.now();
    const cut = await commands.end();
    const took = performance.now() - at;
    assert.ok(took >= 150 && took < 1_500, `${took} ms`);
    assert.deepEqual(cut.map(({ id, ended }) => [id, ended]), [["p1", undefined], ["p2", undefined], ["p3", undefined]]);
    const again = performance.now();
    assert.equal(await commands.end(), cut);
    assert.ok(performance.now() - again < 50);
  });
}

test("the bound is five seconds", () => assert.equal(COMMANDS_END_MS, 5_000));

const shell = (client, command, signal) => client.call("exec.run", { argv: ["/bin/sh", "-c", command], timeoutMs: 60_000 }, { signal });

test("a run of its own (exec.run) still going as its runner closes is cancelled, and waited for until the computer says that it ended", async () => {
  const one = computer(), held = claim();
  const commands = openCommands(one.client, machine, held.of);
  const over = shell(commands.client, "over");
  one.runs[0].end({ ok: true, value: { exitCode: 0, signal: undefined, stdout: "", stderr: "", timedOut: false, truncated: false } });
  assert.equal((await over).ok, true);
  const going = shell(commands.client, "going");
  held.close();
  const cut = await commands.end();
  assert.equal(one.runs[1].running, false, "ended by the time it is said");
  assert.deepEqual(cut.map(({ argv, ended }) => [argv.at(-1), ended]), [["going", "stopped"]]);
  assert.equal((await going).error.code, "aborted");
  assert.deepEqual(one.sent, ["exec.run", "exec.run", "exec.run cancelled"]);
  assert.equal((await shell(commands.client, "after")).error.code, "aborted", "none starts any more");
  assert.equal(one.runs.length, 2);
});

test("one the run's own signal cancelled a moment before the close is waited for too; one that ends by itself meanwhile says its exit code", async () => {
  const one = computer(), held = claim(), own = new AbortController();
  const commands = openCommands(one.client, machine, held.of);
  const first = shell(commands.client, "cancelled", own.signal);
  void shell(commands.client, "ends");
  own.abort();
  assert.equal((await first).error.code, "aborted");
  held.close();
  const ending = commands.end();
  one.runs[1].end({ ok: true, value: { exitCode: 4, stdout: "", stderr: "", timedOut: false, truncated: false } });
  assert.deepEqual((await ending).map(({ argv, ended, exitCode }) => [argv.at(-1), ended, exitCode]), [["cancelled", "stopped", undefined], ["ends", "itself", 4]]);
  assert.equal(one.runs[0].running, false);
});

test("a run whose end the computer never tells is not said to have ended, and holds the close up for the bound alone; long after its cancel it holds nothing up", async () => {
  const one = computer({ mute: true }), held = claim();
  const commands = openCommands(one.client, machine, held.of, 80);
  void shell(commands.client, "going");
  held.close();
  const startedAt = Date.now();
  assert.deepEqual((await commands.end()).map(({ ended }) => ended), [undefined]);
  assert.ok(Date.now() - startedAt < 2_000);

  const [broken, third] = [{ client: { call: async () => { throw new Error("the connection broke"); }, close: () => {} } }, claim()];
  const thrown = openCommands(broken.client, machine, third.of, 5_000);
  await assert.rejects(shell(thrown.client, "breaks"), /the connection broke/);
  third.close();
  assert.deepEqual(await thrown.end(), [], "a call that threw is waited for by nothing");

  const [other, later, own] = [computer({ mute: true }), claim(), new AbortController()];
  const quiet = openCommands(other.client, machine, later.of, 40);
  void shell(quiet.client, "cancelled", own.signal);
  own.abort();
  await tick(120);
  later.close();
  assert.deepEqual(await quiet.end(), []);
});

test("the call that makes the run's first computer is ended there as any other", async () => {
  const one = computer(), held = claim();
  let on;
  const commands = openCommands(one.client, () => on, held.of);
  const going = shell(commands.client, "first");
  on = "c1";
  held.close();
  assert.deepEqual((await commands.end()).map(({ argv, ended }) => [argv.at(-1), ended]), [["first", "stopped"]]);
  assert.equal((await going).error.code, "aborted");
});

test("where no computer was made yet, a command that waits for one is given up at once", async () => {
  const one = computer({ mute: true }), held = claim(), commands = openCommands(one.client, () => undefined, held.of);
  const going = shell(commands.client, "waits");
  held.close();
  const at = performance.now();
  assert.deepEqual(await commands.end(), []);
  assert.ok(performance.now() - at < 1_000);
  assert.equal((await going).error.code, "aborted");
});

/** A command an earlier claim left in the computer, as its runner would have noted it. */
const leftOf = (one, more = {}) => ({ on: "c1", id: one.id, pid: one.pid, at: one.startedAt, ...more });

test("the next claim: a command left running is ended, one that ended meanwhile is said with its exit code, both found past the list's first page", async () => {
  const one = computer(), before = openCommands(one.client, machine, claim().of);
  for (const name of ["first", "second", "third"]) await run(before.client, name);
  one.ends("p2", 3);
  const next = openCommands(one.client, machine, claim().of);
  one.sent.length = 0;
  assert.deepEqual(await next.look(["p3", "p2"].map((id) => leftOf(one.all.get(id)))), [{ ended: "stopped" }, { ended: "itself", exitCode: 3 }]);
  assert.deepEqual(one.sent, ["process.list", "process.list", "process.wait p3", "process.signal p3 KILL", "process.wait p3"]);
  assert.equal(one.all.get("p1").running, true, "one nobody asked about lives on");
});

test("a command whose id, pid or start fits no program here is left alone, and so is all of another computer", async () => {
  const one = computer(), next = openCommands(one.client, machine, claim().of);
  await run(next.client, "another's");
  const program = one.all.get("p1");
  assert.deepEqual(await next.look([leftOf(program, { pid: 7 }), leftOf(program, { id: "p9" }), leftOf(program, { at: program.startedAt - 3_600_000 })]), [{}, {}, {}]);
  assert.equal(program.running, true);
  one.sent.length = 0;
  assert.deepEqual(await next.look([leftOf(program, { on: "c0" })]), [{}]);
  assert.deepEqual(one.sent, [], "another computer's command: nothing is sent");
});

test("a computer that answers no list holds the next claim up for the bound alone, and nothing is known then; a lost claim asks nothing", async () => {
  const one = computer({ mute: true });
  const startedAt = Date.now();
  assert.deepEqual(await openCommands(one.client, machine, claim().of, 60).look([{ on: "c1", id: "p1", pid: 40, at: startedAt }]), [{}]);
  assert.ok(Date.now() - startedAt < 2_000);
  const lost = claim();
  lost.lose();
  one.sent.length = 0;
  assert.deepEqual(await openCommands(one.client, machine, lost.of).look([{ on: "c1", id: "p1", pid: 40, at: startedAt }]), [{}]);
  assert.deepEqual(one.sent, []);
});

test("a program that has ended with no exit code before the runner asks (its memory ran out) is said to have ended by itself, and is sent no signal", async () => {
  const one = computer(), held = claim();
  const commands = openCommands(one.client, machine, held.of);
  await run(commands.client, "make");
  one.ends("p1", null);
  held.close();
  assert.deepEqual((await commands.end()).map(({ ended, exitCode }) => [ended, exitCode]), [["itself", undefined]]);
  assert.ok(!one.sent.some((call) => call.startsWith("process.signal")));
});

test("one the run's own KILL ended a moment before the close was ended by this runner; one a KILL did not end in time is left with that said", async () => {
  const cutFirst = async (computerOf, withinMs) => {
    const one = computer(computerOf), held = claim(), commands = openCommands(one.client, machine, held.of, withinMs);
    await run(commands.client, "make");
    void commands.client.call("process.signal", { id: "p1", signal: "KILL" });
    await tick(10);
    held.close();
    return (await commands.end()).map(({ ended, exitCode, killed }) => ({ ended, exitCode, killed }));
  };
  assert.deepEqual(await cutFirst({}), [{ ended: "stopped", exitCode: undefined, killed: undefined }]);
  assert.deepEqual(await cutFirst({ deaf: true }, 60), [{ ended: undefined, exitCode: undefined, killed: true }]);
});

/** `quiet` of a computer whose own look for what is left (END_LEFT) exits `left`. */
async function quieted(one, commands, left = 0) {
  const answer = commands.quiet();
  for (let n = 0; n < 100 && !one.runs.some(({ argv }) => argv.at(-1) === END_LEFT); n++) await tick();
  one.runs.find(({ argv }) => argv.at(-1) === END_LEFT)?.end({ ok: true, value: { exitCode: left } });
  return await answer;
}

test("a computer to be kept is quieted: its commands, a server started to live on and its owner's program are ended, and nobody starts anything after", async () => {
  const one = computer(), held = claim(), commands = openCommands(one.client, machine, held.of);
  await run(commands.client, "make");
  await run(commands.client, "npm run dev", { waitGroup: true, orphans: "keep" });
  await run(commands.client, "top", {}, { owners: true });
  assert.equal(await quieted(one, commands), true);
  assert.deepEqual([...one.all.values()].map(({ running }) => running), [false, false, false]);
  const sent = one.sent.length;
  assert.equal((await run(commands.client, "make again")).ok, false);
  assert.equal((await run(commands.client, "top", {}, { owners: true })).ok, false);
  assert.equal(one.sent.length, sent, "neither was sent");
});

test("a computer is not said to be quiet where a program was not seen to end, where something it left still runs, or where nothing answers", async () => {
  const quiet = async (how, left) => {
    const one = computer(how), commands = openCommands(one.client, machine, claim().of, 60);
    await run(commands.client, "npm run dev", { waitGroup: true, orphans: "keep" });
    return await quieted(one, commands, left);
  };
  assert.deepEqual([await quiet({}, 0), await quiet({}, 1), await quiet({}, 2), await quiet({ deaf: true }, 0), await quiet({ mute: true }, 0)], [true, false, false, false, false]);
});
