// A stop or a cancel of a sleeping run in the moment its wake opens it again (routes/run-commands.ts): the turn the wake
// opened is ended too, and no turn a person's message opened. The two meet in one instant, so the store is a stand-in here
// that opens the run in between.
import assert from "node:assert/strict";
import { test } from "node:test";

const { runCommandRoutes } = await import("../dist/routes/run-commands.js");
const { CommandRaced } = await import("../dist/store/index.js");
const { wakeInput, wakeTarget } = await import("../dist/run-wakes.js");

const ofTrigger = (id) => ({ kind: "trigger", trigger_id: id, source: "schedule", owner: true });
const TRIGGERS = {
  command: { target: wakeTarget("run-1", { by: "run", reason: "Done.", commands: ["1@10"] }) },
  wake: { target: wakeTarget("run-1", { by: "run", reason: "See.", until: "2027-01-01T00:00:00.000Z" }) },
  other: { target: { kind: "message_run", run_id: "run-1", input: { content: "Hello." } } },
};
const MESSAGES = { "a command": { message_id: "m-command", origin: ofTrigger("command") }, "a wake": { message_id: "m-wake", origin: ofTrigger("wake") }, "a person": { message_id: "m-person" }, "another trigger": { message_id: "m-other", origin: ofTrigger("other") },
  // The turn a wake opened may take that wake away itself: its row is gone, and its message, as the server writes it, is what tells.
  "a wake gone since": { message_id: "m-gone", text: wakeInput([{ id: "gone", source: "schedule", reason: "See.", times: ["2026-12-01T13:00:00Z"] }]).content, origin: ofTrigger("gone") },
  "another trigger gone since": { message_id: "m-other-gone", text: "Hello.", origin: ofTrigger("gone") },
};

/** The routes over one run that reads completed when it is asked for. Once its wakes are ended it is open again with the
 *  messages of `opened`, in order; `then` is one that lands just as the stop is written. */
function routes({ opened = [], commandSeconds, then, env = { AGENTRUN_RUN_WAKES: "1" } } = {}) {
  const seen = { written: [], answers: [], reads: 0, ended: 0 };
  const rows = [];
  const take = (who) => rows.push({ id: rows.length + 1, kind: "steer", refused: null, createdAt: 0, body: MESSAGES[who] });
  const open = () => rows.length > 0;
  const store = {
    settings: { get: async key => { assert.equal(key, "computer_kept:run-1"); return undefined; } },
    commands: async () => [...rows],
    command: async (id, { kind }) => {
      if (then) {
        take(then);
        then = undefined;
        throw new CommandRaced(id, "steer");
      }
      seen.written.push([id, kind]);
      return { id: 1, kind, body: {}, createdAt: 0 };
    },
    runs: { get: async () => undefined, launch: async () => ({ body: {} }), cancelStopped: async () => false, list: async () => [] },
    triggers: { get: async (id) => TRIGGERS[id], all: async () => [] },
  };
  const made = runCommandRoutes({
    store,
    env,
    needRun: async () => ((seen.reads += 1), { id: "run-1", agentId: "sleeper", commandSeconds, terminal: !open(), terminalKind: open() ? undefined : "completed", cancelled: false }),
    runStatusState: async () => ({ status: open() ? "working" : "completed", state: "idle" }),
    triggers: { restWakes: async () => ((seen.ended += 1), opened.forEach(take)) },
    idempotent: (_req, _path, _body, work) => work(),
    send: (_res, status, body) => void seen.answers.push({ status, body }),
  });
  return { made, seen };
}
const url = (query = "") => new URL(`http://agentrun.test/${query}`);

for (const [kind, act, said] of [["stop", (made) => made.stop, "stopped"], ["cancel", (made) => made.cancelRun, "cancel_requested"]]) {
  for (const [what, wake] of [["", "a wake"], [", that turn having taken the wake away since", "a wake gone since"]]) {
    test(`a ${kind} in the moment a wake opens the run again ends the turn it opened${what}`, async () => {
      const { made, seen } = routes({ opened: [wake] });
      await act(made)({}, {}, url(), "run-1");
      assert.deepEqual(seen.written, [["run-1", kind]]);
      assert.equal(seen.answers[0].body[said], true, JSON.stringify(seen.answers[0]));
    });
  }

  for (const [what, given] of [
    ["of a run that sleeps on", {}],
    ["of a run a person's message opens in that moment", { opened: ["a person"] }],
    ["of a run a wake opens and a person then writes to", { opened: ["a wake", "a person"] }],
    ["of a run a person writes to just as the turn its wake opened would be ended", { opened: ["a wake"], then: "a person" }],
    ["of a run another trigger's message opens in that moment", { opened: ["another trigger"] }],
    ["of a run another trigger, deleted since, opens in that moment", { opened: ["another trigger gone since"] }],
  ]) {
    test(`a ${kind} ${what} writes nothing to it`, async () => {
      const { made, seen } = routes(given);
      await act(made)({}, {}, url(), "run-1");
      assert.deepEqual([seen.written, seen.ended], [[], 1]);
      assert.deepEqual([seen.answers[0].status, seen.answers[0].body[said]], [kind === "stop" ? 200 : 202, false], JSON.stringify(seen.answers[0]));
    });
  }

  test(`with scheduled wakes off a ${kind} still ends the turn a command opened`, async () => {
    const { made, seen } = routes({ opened: ["a command"], commandSeconds: 60, env: {} });
    await act(made)({}, {}, url(), "run-1");
    assert.deepEqual(seen.written, [["run-1", kind]]);
    assert.equal(seen.answers[0].body[said], true);
  });

  test(`with the setting off a ${kind} reads the run once and writes nothing, whatever opens it`, async () => {
    const { made, seen } = routes({ opened: ["a wake"], env: {} });
    await act(made)({}, {}, url(), "run-1");
    assert.deepEqual([seen.reads, seen.written, seen.answers[0].body[said]], [1, [], false]);
  });

  test(`a ${kind} that names the last message it knew never ends the turn of a newer wake: 412, and the wakes stay ended`, async () => {
    const { made, seen } = routes({ opened: ["a wake"] });
    await assert.rejects(act(made)({}, {}, url("?last_message_id=none"), "run-1"), (error) => error.code === "precondition_failed" && error.extra.details.last_message_id === "m-wake");
    assert.deepEqual([seen.written, seen.ended], [[], 1]);
  });
}
