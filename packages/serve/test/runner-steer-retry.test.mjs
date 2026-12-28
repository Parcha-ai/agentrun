import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { sendCommand } from "../dist/runner/commands.js";
import { suiteTools } from "../dist/runner/conformance/harness.js";
import { messages } from "../dist/runner/journal-reader.js";
import { quiet } from "../dist/runner/loop.js";
import { startRunner } from "../dist/runner/runner.js";
import * as claude from "./conformance-claude-agent.mjs";
import * as codex from "./conformance-codex.mjs";
import * as pi from "./conformance-pi-adapter.mjs";
import { commandRow, queue, sleep, STEADY_LEASE, stores, until, within } from "./runner-support.mjs";

const first = "Check the dates.";
const second = "Check the totals.";
const third = "Check the units.";
const tries = 3;

for (const [name, specOf, close] of [
  ["Pi", pi.piAdapterSpec, pi.closeOpenSessions],
  ["Claude Code", claude.claudeAgentSpec, claude.closeOpenSessions],
  ["Codex", codex.codexSpec, codex.closeOpenSessions],
]) {
  for (const fault of ["before writing", "after writing", "then stop", "one full round", "every round"]) {
    test(`${name} keeps message order when steer throws — ${fault}`, { timeout: 60_000 }, async (t) => {
      const { server, runners: [store] } = await stores();
      const { tools, slowStarted, letSlowGo } = suiteTools();
      const script = [{ call: "slow" }, { sayLastSteer: true }, { sayLastSteer: true }, { sayLastSteer: true }];
      const requests = [];
      const received = [];
      const spec = specOf({ tools, script, hooks: quiet, received: (one) => received.push(one.text) },
        name === "Claude Code" ? {} : { requests });
      const attempts = [];
      const placed = [];
      const takes = [];
      const answers = [];
      const full = fault === "one full round" || fault === "every round";
      let failing = true;
      const make = createAdapterLoop(async (...args) => {
        const pass = await spec(...args);
        const open = pass.adapter.open;
        pass.adapter.open = async (...args) => {
          const session = await open(...args);
          const steer = session.steer.bind(session);
          session.steer = (text, id, ...rest) => {
            attempts.push([text, id]);
            const fail = text === first && failing;
            if (!full) failing = false;
            if (fail && fault === "before writing") throw new Error("before writing");
            if (fail && fault !== "after writing") return Promise.reject(new Error("not placed"));
            return steer(text, id, ...rest).then(() => {
              if (fail) throw new Error("after writing");
              placed.push(text);
            });
          };
          return session;
        };
        return pass;
      });
      const createLoop = (deps) => {
        const loop = make({ ...deps, journal(claim) {
          const journal = deps.journal(claim);
          return new Proxy(journal, { get(target, key) {
            if (key === "stage") return (patch) => {
              for (const take of patch.take ?? []) takes.push(take.command);
              return target.stage(patch);
            };
            return target[key];
          } });
        } });
        return { ...loop, async command(row) {
          const outcome = await loop.command(row);
          answers.push(outcome);
          return outcome;
        } };
      };
      await queue(server, "run");
      const runner = startRunner({ store, createLoop, name: "runner-a", ...STEADY_LEASE, pollMs: 10, commandPollMs: 10 });
      t.after(async () => { letSlowGo(); await runner.close(); await close(); });
      await within(slowStarted, "the tool call in flight", 30_000);
      // A message for this turn alone stays withdrawn at a stop. Other untaken messages can reopen the run.
      const send = (text) => sendCommand(server, "run", { kind: "steer", body: { text, ...(fault === "then stop" ? { reopens: false } : {}) } });
      const rows = [await send(first)];
      const run = () => server.runs.get("run");
      if (fault === "then stop") {
        await until(() => answers.length, "the failed placement");
        const stop = await sendCommand(server, "run", { kind: "stop" });
        await until(async () => (await run()).state === "stopped", "the stop", 20_000);
        await sleep(350);
        assert.equal((await commandRow(server, "run", stop.id)).refused, null);
        assert.match((await commandRow(server, "run", rows[0].id)).refused, /stopped/);
        assert.equal(attempts.length, 1);
        assert.deepEqual(placed, []);
        assert.deepEqual(answers, [{ taken: true }]);
        return;
      }

      rows.push(await send(second));
      await until(() => answers.length >= 2, "both messages held by the loop");
      assert.deepEqual(answers, [{ taken: true }, { taken: true }]);
      const firstAttempt = [first, `agentrun:command:${rows[0].id}`];
      const round = async (count) => {
        await until(() => attempts.length >= count * tries, "the last attempt of the round");
        await sleep(500);
        assert.deepEqual(attempts, Array(count * tries).fill(firstAttempt));
        assert.deepEqual(takes, []);
        for (const row of rows) assert.equal((await commandRow(server, "run", row.id)).takenAt, null);
      };
      if (full) {
        await round(1);
        failing = fault === "every round";
        rows.push(await send(third));
        if (failing) return round(2);
      }

      const texts = full ? [first, second, third] : [first, second];
      await until(() => placed.length >= texts.length, "the session holds each message");
      assert.deepEqual(attempts, [
        ...Array(full ? tries : 1).fill(firstAttempt),
        ...texts.map((text, i) => [text, `agentrun:command:${rows[i].id}`]),
      ]);
      letSlowGo();
      await until(async () => (await run()).state === "ended", "the answer", 20_000);
      const { epoch, state } = await run();
      const journal = server.journal({ runId: "run", runner: "reader", epoch, until: 0, from: state });
      const record = await messages(journal, BACKGROUND_CONTEXT);
      assert.deepEqual(record.filter((one) => one.role === "steer").map((one) => one.text), texts);
      // The CLI's prompts, or the user inputs in the model's conversation, include each message once.
      const last = requests.at(-1);
      const inputs = last ? (last.messages ?? last.input).filter((one) => one.role === "user") : received;
      assert.deepEqual(JSON.stringify(inputs).match(/Check the (?:dates|totals|units)\./g), texts);
      assert.deepEqual(takes, rows.map((row) => row.id));
      for (const row of rows) {
        const taken = await commandRow(server, "run", row.id);
        assert.ok(taken.takenAt !== null && taken.refused === null);
      }
    });
  }
}
