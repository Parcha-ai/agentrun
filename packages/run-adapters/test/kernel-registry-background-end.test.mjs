// What the runner looks at, to tell the model a background process ended: one `list`, only while a start armed it; each
// end once, with how it ended, how long it ran and the log's last lines; none for an end a tool's answer already gave.
import assert from "node:assert/strict";
import { test } from "node:test";
import { armBackground, backgroundAlive, backgroundWatched, createRegistry, lookBackground, onBackgroundChange, stopBackground } from "@parcha/agentrun-kernel/kernel";
import { localHands, until } from "./registry-support.mjs";

const answer = (text) => async () => ({ text });
const registry = () => createRegistry({ maxExecS: 600, shell: "computer", executors: { read: answer("r"), write: answer("w"), edit: answer("e"), bash: answer("b") } });
/** The hands, with each `list` of its processes counted. */
function counted(hands) {
  const state = { lists: 0 };
  const list = hands.processes.list.bind(hands.processes);
  hands.processes.list = async () => ((state.lists += 1), list());
  return state;
}
const ended = (hands, told, count = 1) => until(async () => ((await lookBackground(hands, told))?.length ?? 0) >= count, `${count} end(s)`);

test("a run that started no background process is never looked at: no list at all", async (t) => {
  const { hands } = localHands({ processes: true });
  t.after(() => hands.processes.reap());
  const seen = counted(hands);
  assert.equal(await lookBackground(hands, new Set()), undefined);
  await registry().invoke("bash_list", {}, { hands });
  const before = seen.lists;
  assert.equal(await lookBackground(hands, new Set()), undefined);
  assert.equal(seen.lists, before, "the look listed nothing");
});

test("an end is found once with its id, how it ended, its command and the log's last lines; then the look stops", async (t) => {
  const { hands } = localHands({ processes: true });
  t.after(() => hands.processes.reap());
  const seen = counted(hands);
  const r = registry();
  await r.invoke("bash_background", { command: "echo first; echo boom >&2; exit 1" }, { hands });
  const told = new Set();
  let found;
  await until(async () => ((found = await lookBackground(hands, told)), found?.length === 1), "the end");
  assert.match(found[0].key, /^1@\d+$/);
  assert.deepEqual({ ...found[0], key: "k", ranMs: typeof found[0].ranMs }, { key: "k", id: "1", command: "echo first; echo boom >&2; exit 1", how: "exited with code 1", ranMs: "number", before: "", tail: "first\nboom\n", log: "background/1/output.log" });
  assert.equal(backgroundWatched(hands), true, "an end not told yet keeps the look");
  told.add(found[0].key);
  assert.deepEqual(await lookBackground(hands, told), [], "told once: nothing more to say");
  const lists = seen.lists;
  assert.equal(await lookBackground(hands, told), undefined, "nothing runs and every end is told: no look");
  assert.equal(seen.lists, lists);
});

test("two that ended are both found by one look, in id order", async (t) => {
  const { hands } = localHands({ processes: true });
  t.after(() => hands.processes.reap());
  const r = registry();
  await r.invoke("bash_background", { command: "echo a; exit 2" }, { hands });
  await r.invoke("bash_background", { command: "echo b" }, { hands });
  await until(async () => (await hands.processes.list()).every((one) => !one.running), "both to end");
  const found = await lookBackground(hands, new Set());
  assert.deepEqual(found.map((one) => [one.id, one.how]), [["1", "exited with code 2"], ["2", "exited with code 0"]]);
});

test("an end the model read itself (bash_output, bash_signal, bash_list) is not found", async (t) => {
  const { hands } = localHands({ processes: true });
  t.after(() => hands.processes.reap());
  const r = registry();
  await r.invoke("bash_background", { command: "exit 3" }, { hands });
  await r.invoke("bash_background", { command: "sleep 30" }, { hands });
  await r.invoke("bash_background", { command: "exit 4" }, { hands });
  await until(async () => (await hands.processes.list()).filter((one) => !one.running).length === 2, "two to end");
  await r.invoke("bash_output", { id: "1" }, { hands });
  assert.deepEqual((await lookBackground(hands, new Set())).map((one) => one.id), ["3"]);
  await r.invoke("bash_list", {}, { hands });
  assert.deepEqual(await lookBackground(hands, new Set()), []);
  await r.invoke("bash_signal", { id: "2", signal: "TERM" }, { hands });
  assert.deepEqual(await lookBackground(hands, new Set()), [], "a signal's answer said it ended");
});

test("a run found with a start in its record is looked at once, as a restart does (armBackground)", async (t) => {
  const { hands } = localHands({ processes: true });
  t.after(() => hands.processes.reap());
  await hands.processes.start({ argv: ["bash", "-c", "echo late; exit 5", "agentrun-background", "1", "echo late; exit 5"], cwd: ".", log: "background/1/output.log", waitGroup: true, orphans: "keep" });
  assert.equal(await lookBackground(hands, new Set()), undefined);
  armBackground(hands);
  await ended(hands, new Set());
});

test("a log's end is cut to whole lines, about 2 KB", async (t) => {
  const { hands } = localHands({ processes: true });
  t.after(() => hands.processes.reap());
  await registry().invoke("bash_background", { command: "for i in $(seq 1 400); do echo line-$i-é; done; exit 1" }, { hands });
  let found;
  await until(async () => ((found = await lookBackground(hands, new Set())), found?.length === 1), "the end");
  assert.ok(found[0].tail.length <= 2048 && found[0].tail.length > 1500, String(found[0].tail.length));
  assert.match(found[0].tail, /^line-\d+-é\n/);
  assert.match(found[0].tail, /line-400-é\n$/);
  // What is ahead of the end comes beside it, up to the size asked, the two one piece of the log.
  const [{ before, tail }] = await lookBackground(hands, new Set(), 1_000);
  assert.equal(tail, found[0].tail);
  assert.ok(Buffer.byteLength(before) >= 1_000 && Buffer.byteLength(before) < 1_020, String(Buffer.byteLength(before)));
  assert.match(before + tail, /line-(\d+)-é\nline-\d+-é\n$/);
  assert.match(before, /-é\n$/, "it ends where the end's first line starts");
});

test("a start's answer says the end is told only while a runner that will tell it watches", async (t) => {
  const { hands } = localHands({ processes: true });
  t.after(() => hands.processes.reap());
  const start = async () => (await registry().invoke("bash_background", { command: "true" }, { hands })).text;
  const promise = /You are told when it ends/;
  assert.doesNotMatch(await start(), promise, "nobody watches: another harness's run");
  let stays;
  const stop = onBackgroundChange(hands, () => {}, () => stays);
  assert.doesNotMatch(await start(), promise, "the run would end with its turn, and the command with it");
  stays = " You are told when it ends.";
  assert.match(await start(), promise);
  stop();
  assert.doesNotMatch(await start(), promise);
});

test("only an answer the model got counts as read, and only for the process it was about", async (t) => {
  const { hands } = localHands({ processes: true });
  t.after(() => hands.processes.reap());
  const r = registry();
  await r.invoke("bash_background", { command: "echo out; exit 6" }, { hands });
  await until(async () => (await hands.processes.list()).every((one) => !one.running), "the end");
  const { list, read } = hands.processes;
  hands.processes.read = async () => { throw new Error("the computer did not answer"); };
  assert.match(JSON.stringify(await r.invoke("bash_output", { id: "1" }, { hands })), /the computer did not answer/);
  hands.processes.read = read;
  assert.deepEqual((await lookBackground(hands, new Set())).map((one) => one.id), ["1"], "the failed read told the model nothing");
  await r.invoke("bash_output", { id: "1" }, { hands });
  assert.deepEqual(await lookBackground(hands, new Set()), []);
  // A box that lost the run's files gives the id again, to another process.
  hands.processes.list = async () => (await list.call(hands.processes)).map((one) => ({ ...one, startedAt: one.startedAt + 60_000 }));
  armBackground(hands);
  assert.deepEqual((await lookBackground(hands, new Set())).map((one) => one.id), ["1"], "the new process's end is not the one read");
});

test("an end whose log reached its cap says so", async (t) => {
  const { hands } = localHands({ processes: true });
  t.after(() => hands.processes.reap());
  await registry().invoke("bash_background", { command: "echo the last line kept" }, { hands });
  await until(async () => (await hands.processes.list()).every((one) => !one.running), "the end");
  assert.deepEqual((await lookBackground(hands, new Set())).map((one) => [one.tail, one.capped]), [["the last line kept\n", undefined]]);
  const { read } = hands.processes;
  hands.processes.read = async (...args) => ({ ...(await read.apply(hands.processes, args)), capped: true });
  assert.deepEqual((await lookBackground(hands, new Set())).map((one) => [one.tail, one.capped]), [["the last line kept\n", true]]);
  // Its size read, its end not: the cap is known all the same.
  let reads = 0;
  hands.processes.read = async (...args) => { if (reads++ > 0) throw new Error("the computer did not answer"); return { ...(await read.apply(hands.processes, args)), capped: true }; };
  assert.deepEqual((await lookBackground(hands, new Set())).map((one) => [one.tail, one.capped]), [[undefined, true]]);
});

test("a log the computer does not give is said to be unread, never empty", async (t) => {
  const { hands } = localHands({ processes: true });
  t.after(() => hands.processes.reap());
  await registry().invoke("bash_background", { command: "echo why it failed; exit 1" }, { hands });
  await until(async () => (await hands.processes.list()).every((one) => !one.running), "the end");
  const { read } = hands.processes;
  // The first read asks for the log's size, the second for its end: either may fail.
  for (const good of [0, 1]) {
    let left = good;
    hands.processes.read = async (...args) => { if (left-- > 0) return read.apply(hands.processes, args); throw new Error("the computer did not answer"); };
    assert.deepEqual((await lookBackground(hands, new Set())).map((one) => one.tail), [undefined]);
  }
});

test("a process started while a look is being made stays watched, though that look's list has none running", async (t) => {
  const { hands } = localHands({ processes: true });
  t.after(() => hands.processes.reap());
  const r = registry();
  await r.invoke("bash_background", { command: "exit 1" }, { hands });
  let found;
  await until(async () => ((found = await lookBackground(hands, new Set())), found?.length === 1), "the end");
  const list = hands.processes.list.bind(hands.processes);
  let during = async () => void (await r.invoke("bash_background", { command: "sleep 30" }, { hands }));
  hands.processes.list = async () => {
    const seen = await list();
    const start = during;
    during = undefined;
    await start?.();
    return seen;
  };
  assert.deepEqual(await lookBackground(hands, new Set([found[0].key])), [], "the look's own list had none running");
  assert.equal(backgroundWatched(hands), true, "the start made meanwhile keeps the next look");
});

test("an end that waits to be told holds the run for 30 s, never for good; a command that runs holds it as long as it runs", async (t) => {
  const { hands } = localHands({ processes: true });
  t.after(() => hands.processes.reap());
  const r = registry();
  await r.invoke("bash_background", { command: "exit 1" }, { hands });
  await until(async () => (await hands.processes.list()).every((one) => !one.running), "the end");
  const at = Date.now();
  for (const now of [at, at + 20_000]) assert.equal((await lookBackground(hands, new Set(), 0, now)).length, 1);
  assert.equal(backgroundWatched(hands, at + 29_000), true, "counted from the first look that found it");
  assert.equal(backgroundWatched(hands, at + 31_000), false);
  assert.equal((await lookBackground(hands, new Set(), 0, at + 40_000)).length, 1, "still looked at: a raise lets it be told");
  await r.invoke("bash_background", { command: "sleep 30" }, { hands });
  assert.equal(backgroundWatched(hands, at + 45_000), true, "a new start holds at once, before any look");
  await lookBackground(hands, new Set(), 0, at + 50_000);
  assert.equal(backgroundWatched(hands, at + 3_000_000), true);
});

test("an answer that says a process ended names it, for the run's record: none for one still running", async (t) => {
  const { hands } = localHands({ processes: true });
  t.after(() => hands.processes.reap());
  const r = registry();
  await r.invoke("bash_background", { command: "exit 3" }, { hands });
  await r.invoke("bash_background", { command: "sleep 30" }, { hands });
  await until(async () => (await hands.processes.list()).filter((one) => !one.running).length === 1, "one to end");
  const keys = new Map((await hands.processes.list()).map((one) => [one.argv[4], `${one.argv[4]}@${one.startedAt}`]));
  const read = async (name, args) => (await r.invoke(name, args, { hands })).endsRead;
  assert.deepEqual(await read("bash_output", { id: "1" }), [keys.get("1")]);
  assert.deepEqual(await read("bash_output", { id: "2" }), []);
  assert.deepEqual(await read("bash_list", {}), [keys.get("1")]);
  assert.deepEqual(await read("bash_signal", { id: "2", signal: "TERM" }), [keys.get("2")]);
});

test("what the computer adds to say follows each background tool's own words", async (t) => {
  const { hands } = localHands({ processes: true });
  t.after(() => hands.processes.reap());
  const r = registry();
  for (const name of ["start", "read", "write"]) {
    const real = hands.processes[name].bind(hands.processes);
    hands.processes[name] = async (...args) => ({ ...(await real(...args)), note: "f is not saved" });
  }
  for (const [tool, args] of [["bash_background", { command: "cat" }], ["bash_input", { id: "1", text: "hi\n" }], ["bash_output", { id: "1" }]]) {
    const answer = await r.invoke(tool, args, { hands });
    assert.match(answer.text, /[^\n]\n+\[f is not saved\]$/, tool);
    assert.notEqual(answer.isError, true, tool);
  }
});

const STOPPED = "stopped by the person at the terminal";
const NO_SUCH = { message: "agentrun: this run has no such background command" };
const ENDED = { message: "agentrun: that background command had ended already" };
/** A box with `commands` started in the background, in order: ids 1, 2, ... */
async function started(t, ...commands) {
  const { hands } = localHands({ processes: true });
  t.after(() => hands.processes.reap());
  const r = registry();
  for (const command of commands) await r.invoke("bash_background", { command }, { hands });
  return { hands, r };
}
const looked = async (hands, told = new Set()) => (await lookBackground(hands, told)).map((one) => [one.id, one.how]);

test("a person's stop ends the one command it names: the other goes on, and the end says who stopped it, to the look and to a tool", async (t) => {
  const { hands, r } = await started(t, "sleep 30", "sleep 30");
  await stopBackground(hands, "1");
  const [end] = await lookBackground(hands, new Set());
  assert.deepEqual([end.id, end.how, end.stopped], ["1", STOPPED, true]);
  assert.deepEqual(await looked(hands, new Set([end.key])), []);
  assert.match((await r.invoke("bash_output", { id: "1" }, { hands })).text, /^Background process 1 was stopped by the person at the terminal\. /);
  assert.match((await r.invoke("bash_list", {}, { hands })).text, /^1: was stopped by the person at the terminal; /m);
  assert.deepEqual(await looked(hands), [], "read there, it is told no more");
  for (const [name, args, so] of [["bash_input", { id: "1", text: "y" }, "it takes no input"], ["bash_signal", { id: "1", signal: "TERM" }, "no signal was sent"]]) {
    const answer = await r.invoke(name, args, { hands });
    assert.deepEqual([answer.isError ?? false, answer.details?.stopped_by, answer.endsRead], [false, "person", [end.key]], name);
    assert.equal(answer.text, `Background process 1 was stopped by the person at the terminal, so ${so}.`);
  }
  assert.deepEqual(backgroundAlive(hands).map((one) => one.id), ["2"]);
});

test("a tool that reads a person's stop before the runner's look does leaves that end to the look, once", async (t) => {
  const { hands, r } = await started(t, "sleep 30");
  await stopBackground(hands, "1");
  assert.match((await r.invoke("bash_list", {}, { hands })).text, /^1: was stopped by the person at the terminal; /m);
  assert.deepEqual(await looked(hands), [["1", STOPPED]]);
  assert.deepEqual(await looked(hands), []);
});

test("a command that ignores TERM is killed", async (t) => {
  const { hands, r } = await started(t, "trap '' TERM; echo ready; sleep 30");
  await until(async () => (await r.invoke("bash_output", { id: "1" }, { hands })).text.includes("ready"), "its trap");
  await stopBackground(hands, "1");
  assert.equal((await hands.processes.list())[0].signal, "KILL");
  assert.deepEqual(await looked(hands), [["1", STOPPED]]);
});

test("an id the run does not know is refused in one sentence, whatever it looks like, and no other process is reached; an ended command has words of its own", async (t) => {
  const { hands } = await started(t, "sleep 30", "exit 0");
  const other = await hands.processes.start({ argv: ["sleep", "30"], cwd: ".", log: "other.log", waitGroup: true, orphans: "keep" });
  const signalled = [];
  const signal = hands.processes.signal;
  hands.processes.signal = async (handle, name) => (signalled.push([handle, name]), signal(handle, name));
  for (const id of ["9", String(other.pid), other.handle, "a1f3c9", "-1", "01", ""]) await assert.rejects(stopBackground(hands, id), NO_SUCH, JSON.stringify(id));
  await until(async () => (await hands.processes.list()).some((one) => !one.running), "one to end");
  await assert.rejects(stopBackground(hands, "2"), ENDED);
  assert.deepEqual(signalled, []);
  assert.deepEqual(await looked(hands), [["2", "exited with code 0"]]);
});

test("a command that exits by itself just before the stop is told with its own exit code, not as stopped", async (t) => {
  const { hands } = await started(t, "read line; exit 7");
  const signal = hands.processes.signal;
  // It was running when the stop looked; it has exited when the signal arrives, which finds no process.
  hands.processes.signal = async (handle, name) => {
    await hands.processes.write(handle, { data: new TextEncoder().encode("go\n") });
    await until(async () => (await hands.processes.list()).every((one) => !one.running), "its own exit");
    return signal(handle, name);
  };
  await assert.rejects(stopBackground(hands, "1"), ENDED);
  const [end] = await lookBackground(hands, new Set());
  assert.equal(end.how, "exited with code 7");
  assert.deepEqual(await looked(hands, new Set([end.key])), []);
});

test("a computer that does not answer a stop is said so", async (t) => {
  const { hands } = await started(t, "sleep 30");
  const unanswered = { message: "agentrun: the run's computer did not stop the command, or did not answer: it may still run" };
  const { list, signal } = hands.processes;
  hands.processes.list = async () => { throw new Error("disconnected"); };
  await assert.rejects(stopBackground(hands, "1"), unanswered);
  hands.processes.list = list;
  hands.processes.signal = async () => { throw new Error("disconnected"); };
  await assert.rejects(stopBackground(hands, "1"), unanswered);
  hands.processes.signal = signal;
  await hands.processes.signal((await hands.processes.list())[0].handle, "TERM");
  await until(async () => (await hands.processes.list()).every((one) => !one.running), "the end");
  assert.deepEqual(await looked(hands), [["1", "ended by signal TERM (exit code 143)"]], "a stop that did not take puts no person on a later end");
});
