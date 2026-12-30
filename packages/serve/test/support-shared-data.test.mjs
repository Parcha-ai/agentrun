// support.mjs serve(): a server a test starts on another server's data (a restart's, `serve(t, { data: first.data })`)
// is closed by the first server's after-hook, its store with it, while the directory is there. The directory goes at the
// file's end, after the stops a test adds later. node:test runs after-hooks in the order they were added, so a hook this
// test adds between the two servers' runs right after the first's: by then the second server must take no connection, and
// the directory must still be there for what the test's later hooks stop.
// It stops the second fixture before asserting, so a failure here does not leave a runner or store alive.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { connect } from "node:net";
import { test } from "node:test";
import { serve } from "./support.mjs";

/** Whether a TCP connection to `url`'s port on loopback is taken (true) or refused (false). */
const answers = (url) => new Promise((resolve) => {
  const socket = connect({ host: "127.0.0.1", port: Number(new URL(url).port) });
  socket.once("connect", () => (socket.destroy(), resolve(true)));
  socket.once("error", () => resolve(false));
});

test("a server started on another's data is closed by the first server's after-hook, and the directory outlives both", { timeout: 60_000 }, async (t) => {
  const first = await serve(t);
  let second;
  const dataPresentAtStoreClose = [];
  // Added after the first server's hook and before the second's: it runs right after the first's.
  t.after(async () => {
    if (!second) return;
    const there = existsSync(first.data);
    const open = await answers(second.baseUrl);
    const ownerCloses = [...dataPresentAtStoreClose];
    await second.stop();
    assert.equal(there, true, "the directory is there for what the hooks after the first server's stop");
    assert.equal(open, false, "the first server's hook closed the server on that directory");
    assert.deepEqual(ownerCloses, [true], "the restarted fixture's store closed while its data directory still existed");
  });
  // A restart: the first lets go of the data (its lock), and the second opens it.
  await first.close();
  second = await serve(t, { data: first.data });
  const closeStore = second.store.close.bind(second.store);
  t.mock.method(second.store, "close", () => {
    dataPresentAtStoreClose.push(existsSync(first.data));
    return closeStore();
  });
  assert.equal(await answers(second.baseUrl), true, "the second server answers while the test runs");
});
