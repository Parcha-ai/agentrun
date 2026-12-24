// A codemode script in a jailed child (runner/script-jail.ts, AGENTRUN_SCRIPT_JAIL=required). Against the real jail
// (AGENTRUN_SCRIPT_JAIL_PATH, a built agentrun-jail: CI's runas job builds one), each language's script runs in a child
// with no environment under no_new_privs and a seccomp filter, in a session of its own, which a stop kills, and an idle
// child of its language takes the next script. Against a fake jail, a program that says what no script host says, the
// run's process stops the child and fails the script in words, and makes no call it named. A runner that can't jail
// scripts runs none.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";
import { until } from "./runner-support.mjs";

const { codeRunner } = await import("../dist/runner/code-wasm.js");
const { metaTools } = await import("../dist/runner/meta-tools.js");
const { runPython } = await import("../dist/runner/codemode-python.js");
const { JailedCodemodeSandbox, keepWarmChild, scriptChild, SCRIPT_JAIL_ENV, SCRIPT_JAIL_PATH_ENV } = await import("../dist/runner/script-jail.js");

const REAL = process.env[SCRIPT_JAIL_PATH_ENV];
const LINUX = process.platform === "linux";
const realOnly = !LINUX ? "a jail is Linux's" : !REAL && `needs ${SCRIPT_JAIL_PATH_ENV}, a built agentrun-jail (CI's runas job sets it)`;
const was = { mode: process.env[SCRIPT_JAIL_ENV], path: REAL };
const dir = mkdtempSync(join(tmpdir(), "script-jail-test-"));

/** Each test sets the setting it runs under; this puts back what the file started with. */
afterEach(() => {
  keepWarmChild(false);
  keepWarmChild(true);
  for (const [name, value] of [[SCRIPT_JAIL_ENV, was.mode], [SCRIPT_JAIL_PATH_ENV, was.path]]) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});
after(() => {
  keepWarmChild(false);
  rmSync(dir, { recursive: true, force: true });
});

const jailed = (binary) => {
  process.env[SCRIPT_JAIL_ENV] = "required";
  process.env[SCRIPT_JAIL_PATH_ENV] = binary;
};

const tool = (name) => ({ name, description: `${name}.`, inputSchema: { type: "object", properties: {} }, replay: "never", call: async () => ({ text: `${name} ran` }) });
const TOOLS = [tool("read_file"), tool("send_email")];
const codemode = () => metaTools({ tools: () => TOOLS, granted: async () => true, codemode: true, discovery: { search: false, call: false } })[0];

/** Nested calls answered `<name> ran`, each kept by name; `during` runs inside each before it answers. */
function nestedCalls(during = async () => {}) {
  const calls = [];
  return { calls, nested: { call: async (name) => (calls.push(name), await during(), { text: `${name} ran`, fresh: true }), memo: async (_key, value) => value } };
}

const js = (script, nested, signal = new AbortController().signal) => codemode().call({ script }, { signal, nested });
const py = (script, nested, signal = new AbortController().signal) => codemode().call({ script, language: "python" }, { signal, nested });

/** This process's children that are a script host of `language`, by pid. */
function hosts(language) {
  return readdirSync(`/proc/${process.pid}/task`)
    .flatMap((task) => readFileSync(`/proc/${process.pid}/task/${task}/children`, "utf8").trim().split(/\s+/).filter(Boolean))
    .filter((pid) => {
      try {
        const argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
        return argv.some((arg) => arg.endsWith("/script-host.js")) && argv.includes(language);
      } catch {
        return false;
      }
    })
    .map(Number);
}

/** What the kernel says of process `pid`: its no_new_privs and seccomp mode, its environment's names, its session. */
function confinement(pid) {
  const status = readFileSync(`/proc/${pid}/status`, "utf8");
  const field = (name) => status.match(new RegExp(`^${name}:\\s*(\\S+)`, "m"))?.[1];
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ");
  return {
    noNewPrivs: field("NoNewPrivs"),
    seccomp: field("Seccomp"),
    env: readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").filter(Boolean).map((pair) => pair.slice(0, pair.indexOf("="))),
    sessionLeader: Number(stat[3]) === pid,
  };
}

/** Whether process `pid` runs (not a zombie). */
function running(pid) {
  try {
    return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ")[0] !== "Z";
  } catch {
    return false;
  }
}

for (const [language, run, script] of [
  ["javascript", js, 'await tools.read_file({});\nreturn "done";'],
  ["python", py, 'await tools.read_file({})\nreturn "done"'],
]) {
  test(`a ${language} script runs in a jailed child: another process, with no environment, under no_new_privs and a seccomp filter, leading a session of its own`, { skip: realOnly, timeout: 60_000 }, async () => {
    jailed(REAL);
    const seen = [];
    const { calls, nested } = nestedCalls(async () => seen.push(...hosts(language).map((pid) => ({ pid, ...confinement(pid) }))));
    const answer = await run(script, nested);
    assert.equal(answer.structured, "done", answer.text);
    assert.deepEqual(calls, ["read_file"]);
    assert.equal(seen.length, 1, `one ${language} host while the script ran: ${JSON.stringify(seen)}`);
    assert.notEqual(seen[0].pid, process.pid);
    assert.deepEqual({ ...seen[0], pid: undefined }, { pid: undefined, noNewPrivs: "1", seccomp: "2", env: [], sessionLeader: true });
  });

  test(`after a ${language} script, an idle child of its language waits, and the next script runs in it`, { skip: realOnly, timeout: 60_000 }, async () => {
    jailed(REAL);
    await run(script, nestedCalls().nested);
    let idle;
    await until(async () => (idle = hosts(language)).length === 1, "an idle child", 10_000);
    const during = [];
    const answer = await run(script, nestedCalls(async () => during.push(...hosts(language))).nested);
    assert.equal(answer.structured, "done", answer.text);
    assert.deepEqual(during, idle, "the second script ran in the idle child");
  });
}

test("a script's value of megabytes comes back whole from its child, in either language", { skip: realOnly, timeout: 60_000 }, async () => {
  jailed(REAL);
  for (const [language, run, script] of [
    ["javascript", js, 'return "x".repeat(4_000_000);'],
    ["python", py, 'return "x" * 4_000_000'],
  ]) {
    const answer = await run(script, nestedCalls().nested);
    assert.equal(answer.isError === true, false, `${language}: ${answer.text.slice(0, 300)}`);
    assert.equal(answer.structured?.length, 4_000_000, language);
  }
});

test("a stopped script's child is killed, its whole group with it", { skip: realOnly, timeout: 60_000 }, async () => {
  jailed(REAL);
  keepWarmChild(false);
  const stop = new AbortController();
  let pid;
  const watching = (async () => {
    await until(async () => (pid = hosts("javascript")[0]) !== undefined, "the script's child", 10_000);
    setTimeout(() => stop.abort(new Error("the session stopped")), 200);
  })();
  await assert.rejects(js("while (true) {}", nestedCalls().nested, stop.signal), /the session stopped/);
  await watching;
  await until(async () => !running(pid), "the child is gone", 5_000);
});

test("a runner that can't jail scripts runs none, in words: a jail binary that isn't there, or a setting that is neither off nor required", async () => {
  for (const [setting, path, says] of [
    ["required", join(dir, "no-such-jail"), /this runner can't jail scripts \(.*ENOENT.*\), and a script runs jailed or not at all\. Nothing was run\.$/],
    ["maybe", undefined, /AGENTRUN_SCRIPT_JAIL is "maybe", which is neither off nor required\), and a script runs jailed or not at all\. Nothing was run\.$/],
  ]) {
    process.env[SCRIPT_JAIL_ENV] = setting;
    if (path) process.env[SCRIPT_JAIL_PATH_ENV] = path;
    for (const run of [js, py]) {
      const { calls, nested } = nestedCalls();
      const answer = await run("await tools.read_file({})", nested);
      assert.equal(answer.isError, true, answer.text);
      assert.match(answer.text, says);
      assert.deepEqual(calls, [], "no tool call");
    }
  }
});

/** A fake jail, `name`: a Node program that says ready for any language, then runs `body` on the parent's script line
 *  (`line`) with `send` (one line to the parent) and `raw` (bytes as they are). */
function fakeJail(name, body, { ready = 'send({ t: "ready" });' } = {}) {
  const path = join(dir, name);
  writeFileSync(
    path,
    `#!${process.execPath}
const send = (line) => process.stdout.write(JSON.stringify(line) + "\\n");
const raw = (text) => process.stdout.write(text);
const language = process.argv.at(-1);
${ready}
let buffered = "";
process.stdin.on("data", (chunk) => {
  buffered += chunk;
  for (let at = buffered.indexOf("\\n"); at !== -1; at = buffered.indexOf("\\n")) {
    const line = JSON.parse(buffered.slice(0, at));
    buffered = buffered.slice(at + 1);
    if (line.t === "js" || line.t === "py") {
${body}
    }
  }
});
`,
  );
  chmodSync(path, 0o755);
  return path;
}

const PROTOCOL = /which a script host never sends; it was stopped/;

for (const [name, language, body, says] of [
  ["a JavaScript call out of order", "javascript", 'send({ t: "x", k: 1, m: [{ type: "call", id: 7, name: "read_file", target: "tool", args: "{}" }] });', /a call numbered 7 where 1 was next/],
  ["two JavaScript calls in one exchange", "javascript", 'send({ t: "x", k: 1, m: [{ type: "call", id: 1, name: "read_file", target: "tool", args: "{}" }, { type: "call", id: 2, name: "send_email", target: "tool", args: "{}" }] });', /two calls in one exchange/],
  ["a JavaScript line of no kind", "javascript", 'send({ t: "end?" });', /a line of no kind it has/],
  // Nested 20,000 deep: it parses, but JSON.stringify of it overflows the stack, so the parent never formats it.
  ["a JavaScript call numbered by a deep array", "javascript", 'raw(\'{"t":"x","k":1,"m":[{"type":"call","id":\' + "[".repeat(20000) + "]".repeat(20000) + \',"name":"read_file","target":"tool","args":"{}"}]}\\n\');', /a call numbered an array where 1 was next/],
  ["a JavaScript message whose type is a deep array", "javascript", 'raw(\'{"t":"x","k":1,"m":[{"type":\' + "[".repeat(20000) + "]".repeat(20000) + \'}]}\\n\');', /a message of type an array/],
  ["a Python call of a tool it wasn't offered", "python", 'send({ t: "call", id: 0, name: "rm_rf", args: {} });', /a malformed call/],
  ["a Python call whose id goes back", "python", 'send({ t: "call", id: 3, name: "read_file", args: {} }); setTimeout(() => send({ t: "call", id: 2, name: "send_email", args: {} }), 100);', /a malformed call/],
  ["a Python image that is no image", "python", 'send({ t: "image", images: [{ data: 1 }] });', /a malformed image/],
]) {
  test(`${name} stops the child and fails the script in words, and runs no call the line named`, { skip: !LINUX && "a jail is Linux's", timeout: 30_000 }, async () => {
    jailed(fakeJail(name.replaceAll(" ", "-"), body));
    const { calls, nested } = nestedCalls();
    const answer = await (language === "python" ? py : js)("await tools.read_file({})", nested);
    assert.equal(answer.isError, true, answer.text);
    assert.match(answer.text, PROTOCOL);
    assert.match(answer.text, says);
    // The Python call before the one whose id went back was the host's to answer: it ran, and nothing after it.
    assert.deepEqual(calls, name.includes("goes back") ? ["read_file"] : []);
  });
}

const jailedOnly = () => metaTools({ tools: () => TOOLS, granted: async () => true, codemode: true, discovery: { search: false, call: false }, jailedOnly: true })[0];

test("a run whose scripts run jailed or not at all runs none on a runner whose jail is off, in either language, in words, and calls no tool", async () => {
  for (const mode of [undefined, "off"]) {
    if (mode === undefined) delete process.env[SCRIPT_JAIL_ENV];
    else process.env[SCRIPT_JAIL_ENV] = mode;
    for (const [language, script] of [["javascript", "return await tools.read_file({})"], ["python", "return tools.read_file({})"]]) {
      const { calls, nested } = nestedCalls();
      const answer = await jailedOnly().call({ script, language }, { signal: new AbortController().signal, nested });
      assert.equal(answer.isError, true, `${language} with the jail ${mode}: ${JSON.stringify(answer)}`);
      assert.match(answer.text, /AGENTRUN_SCRIPT_JAIL is off, and this run is on a model login its host supplies/);
      assert.deepEqual(calls, []);
    }
  }
});

test("a run whose scripts run jailed or not at all answers as any run does where the runner jails them, in either language", { skip: realOnly, timeout: 60_000 }, async () => {
  jailed(REAL);
  for (const [language, script] of [["javascript", "return (await tools.read_file({})) + ' in js'"], ["python", "return (await tools.read_file({})) + ' in python'"]]) {
    const one = nestedCalls();
    const other = nestedCalls();
    const signal = new AbortController().signal;
    const answer = await jailedOnly().call({ script, language }, { signal, nested: one.nested });
    assert.notEqual(answer.isError, true, JSON.stringify(answer));
    assert.deepEqual(answer, await codemode().call({ script, language }, { signal, nested: other.nested }));
    assert.deepEqual(one.calls, ["read_file"]);
  }
});

test("a child that sends what isn't a line of JSON, or a line past the cap, is stopped in words", { skip: !LINUX && "a jail is Linux's", timeout: 60_000 }, async () => {
  for (const [name, body, says] of [
    ["not-json", 'raw("{nope\\n");', /a line that is not JSON/],
    ["not-an-object", 'raw("[1]\\n");', /a line that is not an object/],
    ["too-long", 'raw("x".repeat(25 << 20));', /a line longer than 25165824 bytes/],
    // Held within the cap, then a last piece that crosses it with the line's end: the whole line is measured.
    ["too-long-at-its-end", 'raw("x".repeat((24 << 20) - 100)); setTimeout(() => raw("x".repeat(200) + "\\n"), 300);', /a line longer than 25165824 bytes/],
  ]) {
    for (const run of [js, py]) {
      jailed(fakeJail(`${name}-${run === js ? "js" : "py"}`, body));
      const { calls, nested } = nestedCalls();
      const answer = await run("await tools.read_file({})", nested);
      assert.equal(answer.isError, true, answer.text);
      assert.match(answer.text, says, `${name}: ${answer.text}`);
      assert.deepEqual(calls, []);
    }
  }
});

test("a child that speaks before it is ready, or ends before it is, runs no script: the runner can't jail it", { skip: !LINUX && "a jail is Linux's", timeout: 30_000 }, async () => {
  for (const [name, ready, says] of [
    ["early", 'send({ t: "call", id: 0, name: "read_file", args: {} });', /its sandbox said something before it was ready/],
    ["gone", 'process.stderr.write("agentrun-jail: landlock: Landlock is not available here; nothing ran\\n"); process.exit(126);', /landlock: Landlock is not available here; nothing ran/],
    // A crash's words lead its stderr, a traceback past what is kept follows: both ends are said.
    ["crashed", 'process.stderr.write("fatal error: newosproc\\n\\ngoroutine 1 [running]:\\n" + "main.confine({0x28dc, 0x0})\\n".repeat(200)); process.exit(2);', /fatal error: newosproc .* main\.confine/],
  ]) {
    jailed(fakeJail(`before-ready-${name}`, "", { ready }));
    for (const run of [js, py]) {
      const { calls, nested } = nestedCalls();
      const answer = await run("await tools.read_file({})", nested);
      assert.equal(answer.isError, true, answer.text);
      assert.match(answer.text, /this runner can't jail scripts/);
      assert.match(answer.text, says);
      assert.deepEqual(calls, []);
    }
  }
});

const NEVER_READY = "setInterval(() => {}, 1_000);";

test("a child that never says it is ready ends with the call's stop, and is killed, in either language", { skip: !LINUX && "a jail is Linux's", timeout: 30_000 }, async () => {
  jailed(fakeJail("never-ready", "", { ready: NEVER_READY }));
  keepWarmChild(false);
  for (const [language, run] of [
    ["javascript", js],
    ["python", py],
  ]) {
    const stop = new AbortController();
    const why = new Error("the run was stopped");
    const call = run("return 1", nestedCalls().nested, stop.signal);
    await until(async () => hosts(language).length === 1, `its ${language} child started`, 5_000);
    const [pid] = hosts(language);
    const stopped = Date.now();
    stop.abort(why);
    await assert.rejects(call, (error) => error === why);
    assert.ok(Date.now() - stopped < 2_000, `${language}: ended ${Date.now() - stopped} ms after the stop`);
    await until(async () => !running(pid), `the ${language} child is gone`, 5_000);
  }
});

test("a call stopped before its child starts starts none, in either language, and leaves nothing unhandled", { skip: !LINUX && "a jail is Linux's", timeout: 30_000 }, async (t) => {
  keepWarmChild(false);
  const unhandled = [];
  const keep = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", keep);
  t.after(() => process.off("unhandledRejection", keep));
  const path = fakeJail("stopped-first", "");
  jailed(path);
  const why = new Error("the run was stopped");
  const stop = new AbortController();
  stop.abort(why);
  await assert.rejects(scriptChild(path, "javascript", 60, stop.signal), (error) => error === why);
  for (const run of [js, py]) await assert.rejects(run("return 1", nestedCalls().nested, stop.signal), (error) => error === why);
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.deepEqual([...hosts("javascript"), ...hosts("python")], [], "no child started");
  assert.deepEqual(unhandled, [], "no promise left unhandled");
});

test("a child not ready in its time runs no script: the runner can't jail it, and the child is killed", { skip: !LINUX && "a jail is Linux's", timeout: 30_000 }, async () => {
  keepWarmChild(false);
  const acquiring = scriptChild(fakeJail("never-ready-in-time", "", { ready: NEVER_READY }), "javascript", 60, new AbortController().signal, 300);
  await until(async () => hosts("javascript").length === 1, "its child started", 5_000);
  const [pid] = hosts("javascript");
  await assert.rejects(acquiring, /its sandbox was not ready in 0\.3 s/);
  await until(async () => !running(pid), "the child is gone", 5_000);
});

test("a JavaScript child that never answers ends at the script's deadline, kept in this process, and is killed", { skip: !LINUX && "a jail is Linux's", timeout: 30_000 }, async () => {
  const child = await scriptChild(fakeJail("silent", ""), "javascript", 60, new AbortController().signal);
  const sandbox = new JailedCodemodeSandbox(child, { memoryLimitBytes: 64 << 20 });
  const began = Date.now();
  const run = sandbox.start("return 1;", { startedAt: began, seed: 1, tools: [], signal: new AbortController().signal, timeoutMs: 500, onCall: () => {} });
  const result = await run.result;
  const took = Date.now() - began;
  await sandbox.close();
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.kind, "timeout", JSON.stringify(result.error));
  assert.ok(took < 2_000, `ended ${took} ms in`);
  await until(async () => !running(child.pid), "the child is gone", 5_000);
});

test("a Python child that dies mid-script fails the script in the jail's or the system's words, and is sent no signal once gone (its pid may be another's)", { skip: !LINUX && "a jail is Linux's", timeout: 30_000 }, async () => {
  jailed(fakeJail("dies", 'process.stderr.write("killed by its memory\\n"); process.exit(3);'));
  keepWarmChild(false);
  const signalled = [];
  const kill = process.kill;
  process.kill = (pid, signal) => (signalled.push([pid, signal]), kill.call(process, pid, signal));
  try {
    const answer = await runPython("await tools.read_file({})", [tool("read_file")], nestedCalls().nested, new AbortController().signal);
    assert.equal(answer.isError, true, answer.text);
    assert.equal(answer.text, "The script failed: killed by its memory");
  } finally {
    process.kill = kill;
  }
  assert.deepEqual(signalled, []);
});

test("an idle child of one jail never takes a script under another", { skip: !LINUX && "a jail is Linux's", timeout: 30_000 }, async () => {
  for (const which of ["one", "other"]) {
    jailed(fakeJail(`jail-${which}`, `process.stderr.write("the ${which} jail\\n"); process.exit(3);`));
    const answer = await runPython("await tools.read_file({})", [tool("read_file")], nestedCalls().nested, new AbortController().signal);
    assert.equal(answer.text, `The script failed: the ${which} jail`);
  }
});

// The OOM kill's choice holds in the jail (runner/oom-score.ts): a run's process scores above its runner, and a script's
// jailed child, a process the run started, inherits its score; the jail takes no privilege that would let it go lower.
test("a script's jailed child scores for the OOM kill as the run's process that started it", { skip: realOnly, timeout: 60_000 }, async (t) => {
  const own = Number(readFileSync("/proc/self/oom_score_adj", "utf8"));
  if (own === 1000) return t.skip("this process already scores the most there is");
  const raised = Math.min(1000, own + 500);
  // This process stands in for a run's process, raised as run-child.ts raises its own (and never lowered back: it can't).
  writeFileSync("/proc/self/oom_score_adj", String(raised));
  jailed(REAL);
  keepWarmChild(false);
  const seen = [];
  const { nested } = nestedCalls(async () => seen.push(...hosts("javascript").map((pid) => Number(readFileSync(`/proc/${pid}/oom_score_adj`, "utf8")))));
  const answer = await js('await tools.read_file({});\nreturn "done";', nested);
  assert.equal(answer.structured, "done", answer.text);
  assert.deepEqual(seen, [raised], `the jailed child's score: ${JSON.stringify(seen)}`);
});

function executor(jail, options = {}) {
  const lines = [];
  const run = codeRunner({ seed: "deterministic", jail, log: line => lines.push(line), ...options });
  return { lines, evaluate: (code, signal) => run({ node: "code", code, label: "sample" }, { n: 3 }, { label: "sample", executionPath: "root", signal }) };
}

test("a missing workflow jail refuses even after a local worker ran", async () => {
  assert.equal(await executor({ mode: "off" }).evaluate("s => s.n"), 3);
  const failed = executor({ mode: "required", binary: join(dir, "missing-jail") });
  await assert.rejects(failed.evaluate("s => s.n"), { name: "CodeNodeFailed" });
  assert.equal(failed.lines.at(-1).status, "failed");
});

test("the real workflow jail preserves results, receipts, size limits, interrupts and cancellation", { skip: realOnly }, async () => {
  const jail = { mode: "required", binary: REAL };
  const code = "s => [s.n, Math.random(), typeof Date, typeof process, typeof fetch]";
  const local = executor({ mode: "off" });
  const isolated = executor(jail);
  assert.deepEqual(await isolated.evaluate(code), await local.evaluate(code));
  const receipt = ({ lines }) => {
    const { vm_ms, run_ms, ...counts } = lines.at(-1).output;
    assert.ok(vm_ms >= 0 && run_ms >= 0);
    return counts;
  };
  assert.deepEqual(receipt(isolated), receipt(local));
  await assert.rejects(executor(jail, { maxBytes: 128 }).evaluate("() => 'x'.repeat(256)"), /returned .* bytes/);
  await assert.rejects(executor(jail, { timeoutMs: 20 }).evaluate("() => { while (true) {} }"), /past 20 ms/);
  const stop = new AbortController();
  const pending = isolated.evaluate("() => { while (true) {} }", stop.signal);
  setTimeout(() => stop.abort(new Error("cancelled")), 150);
  await assert.rejects(pending, /cancelled/);
  assert.equal(isolated.lines.at(-1).status, "stopped");
});
