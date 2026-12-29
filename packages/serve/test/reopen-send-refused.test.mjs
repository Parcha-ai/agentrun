// A message to an ended run opens it again, and is its next turn. One that can't be sent is refused by name, and began no
// turn: a message behind it is asked as the run's turn, and with none behind it the run ends again on the end it had.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { sendCommand } from "../dist/runner/commands.js";
import { suiteTools } from "../dist/runner/conformance/harness.js";
import { journalEntries, messagesOf } from "../dist/runner/journal-reader.js";
import { quiet } from "../dist/runner/loop.js";
import { startRunner } from "../dist/runner/runner.js";
import * as claude from "./conformance-claude-agent.mjs";
import * as codex from "./conformance-codex.mjs";
import * as pi from "./conformance-pi-adapter.mjs";
import { commandRow, queue, STEADY_LEASE, stores, until } from "./runner-support.mjs";

const NEVER = "Check the dates.";
const BEHIND = "Check the totals.";
const HARNESSES = [
  ["Pi", pi.piAdapterSpec, pi.closeOpenSessions],
  ["Claude Code", claude.claudeAgentSpec, claude.closeOpenSessions],
  ["Codex", codex.codexSpec, codex.closeOpenSessions],
];

for (const [name, specOf, close] of HARNESSES) {
  for (const behind of [true, false]) {
    test(`${name}: a message that can't be sent to an ended run is refused, and ${behind ? "the one behind it is answered" : "the run keeps the end it had"}`, { timeout: 90_000 }, async (t) => {
      const { server, runners: [store] } = await stores();
      const { tools } = suiteTools();
      const sends = [];
      let refused = 0;
      const spec = specOf({ tools, script: [{ say: "first answer" }, { sayLastSteer: true }], hooks: quiet, received: () => {} }, name === "Claude Code" ? {} : { requests: [] });
      const createLoop = createAdapterLoop(async (...args) => {
        const pass = await spec(...args);
        const open = pass.adapter.open;
        pass.adapter.open = async (...opened) => {
          const session = await open(...opened);
          const send = session.send.bind(session);
          session.send = (text, ...rest) => {
            if (text === NEVER) { refused++; return Promise.reject(new Error("not placed")); }
            sends.push(text);
            return send(text, ...rest);
          };
          return session;
        };
        return pass;
      });
      await queue(server, "run");
      const runner = startRunner({ store, createLoop, name: "runner-a", ...STEADY_LEASE, pollMs: 10, commandPollMs: 10 });
      t.after(async () => { await runner.close(); await close(); });
      const ended = (after) => until(async () => { const run = await server.runs.get("run"); return ["ended", "failed", "stopped"].includes(run.state) && run.epoch > after ? run : undefined; }, "the run to end", 30_000);
      const answers = async () => messagesOf(await journalEntries(server.readJournal("run"), BACKGROUND_CONTEXT)).filter((message) => message.role === "model").map((message) => message.text);
      const first = await ended(0);
      assert.equal(first.state, "ended", String(first.summary));
      const before = await answers();
      assert.equal(before.length, 1, JSON.stringify(before));
      const sent = sends.length;

      // Both rows stand before a runner claims the run again, in the order they were sent.
      const row = await server.runs.reopen("run", { kind: "steer", body: { text: NEVER } });
      const next = behind ? await sendCommand(server, "run", { kind: "steer", body: { text: BEHIND } }) : undefined;
      const last = await ended(first.epoch);
      assert.equal(last.state, "ended", String(last.summary));
      assert.equal(refused, 1, "tried once");
      const never = await commandRow(server, "run", row.id);
      assert.match(never.refused ?? "", /the follow-up was not placed/);
      assert.deepEqual(sends.slice(sent), behind ? [BEHIND] : []);
      if (next) assert.equal((await commandRow(server, "run", next.id)).refused, null);
      const after = await answers();
      assert.deepEqual(after.slice(0, 1), before);
      assert.equal(after.length, behind ? 2 : 1, `one answer for each message that was sent: ${JSON.stringify(after)}`);
      if (behind) assert.ok(after[1].includes(BEHIND), after[1]);
    });
  }
}
