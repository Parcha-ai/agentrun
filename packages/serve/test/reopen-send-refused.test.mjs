// A message to an ended run opens it again, and is its next turn. One that can't be sent is refused by name, and began no
// turn: a message behind it, or sent meanwhile, is answered once, and with neither the run ends again on the end it had.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { sendCommand } from "../dist/runner/commands.js";
import { suiteTools } from "../dist/runner/conformance/harness.js";
import { journalEntries, messagesOf } from "../dist/runner/journal-reader.js";
import { quiet } from "../dist/runner/loop.js";
import { startRunner } from "../dist/runner/runner.js";
import { STOPPED_WHILE_SENDING, WITHDRAWN_BY_STOP } from "../dist/store/store.js";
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

const NEXT = { behind: "the one behind it is answered", meanwhile: "one sent meanwhile is answered", none: "the run keeps the end it had" };

for (const [name, specOf, close] of HARNESSES) {
  for (const [second, outcome] of Object.entries(NEXT)) {
    test(`${name}: a message that can't be sent to an ended run is refused, and ${outcome}`, { timeout: 90_000 }, async (t) => {
      const { server, runners: [store] } = await stores();
      const { tools } = suiteTools();
      let refused = 0;
      let next;
      const sendNext = async () => { next = await sendCommand(server, "run", { kind: "steer", body: { text: BEHIND } }); };
      const spec = specOf({ tools, script: [{ say: "first answer" }, { sayLastSteer: true }], hooks: quiet, received: () => {} }, name === "Claude Code" ? {} : { requests: [] });
      const createLoop = createAdapterLoop(async (...args) => {
        const pass = await spec(...args);
        const open = pass.adapter.open;
        pass.adapter.open = async (...opened) => {
          const session = await open(...opened);
          const send = session.send.bind(session);
          session.send = async (text, ...rest) => {
            if (text !== NEVER) return await send(text, ...rest);
            refused++;
            if (second === "meanwhile") await sendNext();
            throw new Error("not placed");
          };
          return session;
        };
        return pass;
      });
      await queue(server, "run");
      const start = () => startRunner({ store, createLoop, name: "runner-a", ...STEADY_LEASE, pollMs: 10, commandPollMs: 10 });
      let runner = start();
      t.after(async () => { await runner.close(); await close(); });
      const ended = (after) => until(async () => { const run = await server.runs.get("run"); return ["ended", "failed", "stopped"].includes(run.state) && run.epoch > after ? run : undefined; }, "the run to end", 30_000);
      const answers = async () => messagesOf(await journalEntries(server.readJournal("run"), BACKGROUND_CONTEXT)).filter((message) => message.role === "model").map((message) => message.text);
      const first = await ended(0);
      assert.equal(first.state, "ended", String(first.summary));
      const before = await answers();
      assert.equal(before.length, 1, JSON.stringify(before));

      // No runner is up until the rows stand, in the order they were sent.
      await runner.close();
      const row = await server.runs.reopen("run", { kind: "steer", body: { text: NEVER } });
      if (second === "behind") await sendNext();
      runner = start();
      if (second !== "none") await until(async () => (await answers()).length > 1, "the second message's answer", 30_000);
      const last = await ended(first.epoch);
      assert.equal(last.state, "ended", String(last.summary));
      assert.equal(refused, 1, "tried once");
      const never = await commandRow(server, "run", row.id);
      assert.match(never.refused ?? "", /the follow-up was not placed/);
      if (next) assert.equal((await commandRow(server, "run", next.id)).refused, null);
      const after = await answers();
      assert.deepEqual(after.slice(0, 1), before);
      assert.equal(after.length, next ? 2 : 1, `one answer for each message that was sent: ${JSON.stringify(after)}`);
      if (next) assert.ok(after[1].includes(BEHIND), after[1]);
    });
  }
}

// The stop closes the session while the message is being sent, so its send fails.
const STOPS = [
  // A CLI may have the message already; pi has it only once the send is through.
  ["a person's stop", { kind: "stop", body: {} }, STOPPED_WHILE_SENDING, WITHDRAWN_BY_STOP],
  ["the host's stop", { kind: "stop", body: { by_host: true } }, "the follow-up was not placed: not placed"],
  ["a cancel", { kind: "cancel", body: {} }, "the follow-up was not placed: not placed"],
];
for (const [name, specOf, close] of HARNESSES) {
  for (const [who, command, toCli, toPi = toCli] of STOPS) {
    test(`${name}: a message whose send ${who} cuts is told in the words for it, once, and the model isn't asked with it`, { timeout: 90_000 }, async (t) => {
      const { server, runners: [store] } = await stores();
      const { tools } = suiteTools();
      const spec = specOf({ tools, script: [{ say: "first answer" }, { sayLastSteer: true }], hooks: quiet, received: () => {} }, name === "Claude Code" ? {} : { requests: [] });
      let tried = 0;
      const stopping = Promise.withResolvers();
      const adapterLoop = createAdapterLoop(async (...args) => {
        const pass = await spec(...args);
        const open = pass.adapter.open;
        pass.adapter.open = async (...opened) => {
          const session = await open(...opened);
          const send = session.send.bind(session);
          session.send = async (text, ...rest) => {
            if (text !== NEVER) return await send(text, ...rest);
            tried++;
            await sendCommand(server, "run", command);
            await stopping.promise;
            throw new Error("not placed");
          };
          return session;
        };
        return pass;
      });
      const createLoop = (...args) => {
        const loop = adapterLoop(...args);
        const stop = loop.stop.bind(loop);
        loop.stop = (reason) => { const stopped = stop(reason); if (reason.kind === "command") stopping.resolve(); return stopped; };
        return loop;
      };
      await queue(server, "run");
      const start = () => startRunner({ store, createLoop, name: "runner-a", ...STEADY_LEASE, pollMs: 10, commandPollMs: 10 });
      let runner = start();
      t.after(async () => { await runner.close(); await close(); });
      const ended = (after) => until(async () => { const run = await server.runs.get("run"); return ["ended", "failed", "stopped"].includes(run.state) && run.epoch > after ? run : undefined; }, "the run to end", 30_000);
      const first = await ended(0);
      await runner.close();
      const row = await server.runs.reopen("run", { kind: "steer", body: { text: NEVER } });
      runner = start();
      const last = await ended(first.epoch);
      assert.deepEqual([last.state, tried, (await commandRow(server, "run", row.id)).refused], ["stopped", 1, name === "Pi" ? toPi : toCli]);
      const said = messagesOf(await journalEntries(server.readJournal("run"), BACKGROUND_CONTEXT)).map((message) => message.text);
      assert.equal(said.filter((text) => text.includes(NEVER)).length, 0, JSON.stringify(said));
    });
  }
}
