import assert from "node:assert/strict";
import { test } from "node:test";
import { SUBJECTS, talking, takenOver, until } from "./stop-after-message-support.mjs";

function row(name, from, message, when = "after") {
  const subject = SUBJECTS[name];
  test(`${name}: a stop from ${from} after another runner has its run ends the turn, and ${message} is answered once`, { timeout: 300_000, skip: subject.skip }, async (t) => {
    const talk = await talking(t, subject);
    const next = async () => assert.equal((await talk.api("POST", "/messages", { content: "say 3" })).status, 202);
    try {
      await talk.begins("drop 2");
      const posted = await talk.posted();
      if (when === "behind") await next();
      const go = await takenOver(t, talk);
      const terminal = from === "its terminal" ? await talk.rejoined() : undefined;
      if (terminal) {
        assert.equal(await terminal.stop(), subject.stopped);
        if (when === "immediate") await next();
        go();
      } else {
        const stopping = talk.api("POST", "/stop", {});
        await until(async () => (await talk.server.store.commands(talk.id, 0)).some(({ kind }) => kind === "stop"), "the stop on the run's record");
        go();
        const stop = await stopping;
        assert.deepEqual([stop.status, stop.body.stopped], [200, true]);
      }

      if (when === "after") {
        await until(async () => (await talk.posted()) > posted || (await talk.api("GET", "")).body.state === "idle", "the turn ends", 60_000);
        assert.equal(await talk.posted(), posted, "the model is not asked for drop 2 again");
        if (terminal) await until(() => terminal.ends() > 0, "its terminal hears that the turn ended", 60_000);
        await talk.rested("drop 2");
        if (terminal) await until(async () => (await talk.api("GET", "")).body.status === "working", "the run held for its terminal", 10_000);
        const { status, state, pending } = (await talk.api("GET", "")).body;
        assert.deepEqual([status, state, pending?.kind], terminal ? ["working", "idle", undefined] : ["input_required", "idle", "stopped"]);
        if (terminal) assert.equal(await terminal.say("say 3"), undefined);
        else await next();
      }
      await talk.over("say 3");
      assert.deepEqual(await talk.asked(), ["say 1", "drop 2", "say 3"]);
      assert.equal(await talk.posted(), posted + 1, "only the next message was asked");
      const rows = await talk.texts("user_message");
      for (const words of ["drop 2", "say 3"]) {
        assert.equal(rows.filter((text) => text.includes(words)).length, 1, `${words} on the timeline once`);
      }
    } finally {
      t.diagnostic(`model requests: ${JSON.stringify(await talk.asked())}`);
    }
  });
}

for (const name of Object.keys(SUBJECTS)) row(name, "the run's page", "the next message");
row("pi", "its terminal", "the next message");
row("pi", "its terminal", "a message waiting behind it", "behind");
row("pi", "its terminal", "a message sent right after it", "immediate");
