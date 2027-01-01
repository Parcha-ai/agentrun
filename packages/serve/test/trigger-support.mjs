// The triggers' tests' own: a fake clock for the engine, a schedule's body, a trigger's settled firings, and a host's
// launch hook that the install hands firings to.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { RUN_CHANGES_PAGE } from "../dist/store/store.js";
import { agent } from "./support.mjs";

/** The longest a server's timer sleeps (triggers.ts LOOK_MS): with nothing nearer to do, it is armed for this. */
export const LOOK_MS = 30_000;
export const onlyLooks = (clock) => clock.timer?.at === clock.now() + LOOK_MS;

/** A real clock for a server's `triggerClock`, whose timer sleeps 100 ms at most: the engine then sees soon what a test
 *  writes into the store itself, which no server is told of. An early look changes nothing but when the timer looks. */
export const quickClock = {
  now: Date.now,
  arm(fire, ms) {
    const timer = setTimeout(fire, Math.min(ms, 100));
    timer.unref();
    return { clear: () => clearTimeout(timer) };
  },
};

/** The triggers' clock: `to(time)` moves it, and fires the one timer the engine holds once its time has come. */
export function fakeClock(start) {
  const clock = {
    t: Date.parse(start),
    timer: null,
    /** Whether a timer armed for a time already come fires by itself, as a real one does (armed sets it); else it waits
     *  for the next move. */
    late: false,
    now: () => clock.t,
    arm(fire, ms) {
      const held = { at: clock.t + ms, fire };
      clock.timer = held;
      if (clock.late && ms <= 0) setImmediate(() => void (clock.timer === held && ((clock.timer = null), fire())));
      return { clear: () => void (clock.timer === held && (clock.timer = null)) };
    },
    to(time) {
      clock.t = Date.parse(time);
      const held = clock.timer;
      if (held && held.at <= clock.t) {
        clock.timer = null;
        held.fire();
      }
    },
  };
  return clock;
}

/** Until the engine's one timer is armed for `at` (ms) or sooner, so a move of the clock to `at` fires it. That timer need
 *  not be the one for what is due at `at`: the engine arms its next look (LOOK_MS) past a firing it still has in hand. The
 *  tick at `at` then passes that firing over, and the engine arms for it once it lets go, at a time already come: from
 *  such a timer on, the clock fires one like it by itself. */
export async function armed(clock, at, ms = 10_000) {
  await until(() => clock.timer !== null && clock.timer.at <= at, ms, `the timer armed by ${new Date(at).toISOString()}`);
  clock.late = clock.timer.at < at || at - clock.t >= LOOK_MS;
}

/** A case whose firing must run on a runner that dispatches it and delivers its commands: the fired run executes, reaches a
 *  state (working, parked on a person, waiting on a tool-call approval or at its door), and the firing reads or messages it.
 *  A fired run does run on the runner beside a test's server (support.mjs's serve) now: a case still off under these words
 *  either has not been looked at since, or expects of the server something else than it does today. */
export const RUN_EXEC = "waits on running a fired run on the runner (dispatch and command delivery)";
export const keyOf = (kind, id, what) => `fir_${createHash("sha256").update(`${kind}\n${id}\n${what}`).digest("hex").slice(0, 32)}`;
export const schedule = (id, source, extra = {}) => ({ name: "nightly", source: { kind: "schedule", ...source }, target: { kind: "start_run", agent_id: id, input: { content: "Say hello." }, max_cost_usd: 0.5 }, ...extra });

export async function made(api, id, extra) {
  assert.equal((await api("POST", "/agents", agent(id, extra))).status, 201);
}

/** `check`'s answer once it is truthy, read every 10 ms for up to `ms`; its last answer when the time runs out, or, given
 *  `what`, a failed assert in those words. For what the server does after the change a test can await (a sender told of a
 *  pause that follows it), so the assert after it reads the outcome, not the timing. */
export async function until(check, ms = 5_000, what = undefined) {
  for (const end = Date.now() + ms; ; await sleep(10)) {
    const answer = await check();
    if (answer || Date.now() >= end) {
      if (!answer && what !== undefined) assert.fail(what);
      return answer;
    }
  }
}

/** The store's refusal of a firing's run (its run row is not there), on a firing still due or one that failed of it. */
const runRowMissing = (f) => /FOREIGN KEY constraint failed/.test(`${f.reason ?? ""} ${f.error?.message ?? ""}`);

/** The trigger's firings, newest first, once it holds at least `n` and none is still due. A firing whose run row the store
 *  refused ends the wait at once, under RUN_EXEC's words: the case waits on running a fired run, and waiting out the bound
 *  would only cost its time. Any other firing that does not settle waits the whole bound and fails as it would. */
export async function firings(api, id, n) {
  for (const end = Date.now() + 30_000; ; await sleep(50)) {
    const { status, body } = await api("GET", `/triggers/${id}/firings`);
    assert.equal(status, 200, JSON.stringify(body));
    const refused = body.firings.find(runRowMissing);
    if (refused) throw new Error(`${RUN_EXEC}: the store refused firing ${refused.key}'s run row (${refused.status})`);
    if (body.firings.length >= n && body.firings.every((f) => f.status !== "due")) return body.firings;
    assert.ok(Date.now() < end, `no ${n} settled firings: ${JSON.stringify(body.firings)}`);
  }
}

/** The path a launch-hook fake takes firings at. */
const HOOK_PATH = "/agentrun/firings";

/** A host's launch hook on 127.0.0.1. Only a POST to its path (any query) is kept in `got` and answered by
 *  `answer(res, sent, n)` (default 202 `{}`); any other request gets 404 unread, so `got` counts the firings handed. A
 *  POST cut short or not JSON gets 400. */
export async function hookServer(t, answer = (res) => res.writeHead(202, { "content-type": "application/json" }).end("{}")) {
  const got = [];
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || new URL(req.url, "http://h").pathname !== HOOK_PATH) {
      req.resume();
      res.writeHead(404).end();
      return;
    }
    let sent;
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const kept = { method: req.method, headers: req.headers, body: Buffer.concat(chunks) };
      got.push(kept);
      sent = kept.sent = JSON.parse(kept.body.toString("utf8"));
    } catch {
      if (!res.headersSent && !res.destroyed) res.writeHead(400).end();
      return;
    }
    // An answer that throws (its server stopped under it) fails its test by what it leaves undone, not here.
    await Promise.resolve().then(() => answer(res, sent, got.length)).catch(() => {
      if (!res.headersSent && !res.destroyed) res.writeHead(500).end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  return { url: `http://127.0.0.1:${server.address().port}${HOOK_PATH}`, got };
}

/** A launch hook that drops the connection: a listener on 127.0.0.1 this test owns until its end, which reads each request
 *  whole and then closes its socket unanswered, so a POST to `url` is sent and never answered, the same every time (the
 *  fetch's UND_ERR_SOCKET). Never a port that was closed: another process could bind it. */
export async function droppingServer(t) {
  const server = createServer((req) => {
    req.resume();
    req.on("end", () => req.socket.destroy());
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}${HOOK_PATH}`, port };
}

/** What a test that expects nothing to be told, started or sent waits for in place of a fixed time: a sign from the loop
 *  that would have done it. */
export const looked = {
  /** No row that `of` picks has a time still to fire or a firing still due, so no later look at the triggers starts or
   *  sends anything of it. `look` is called before each read, to move the clock on to what is due. */
  atRows: async (store, of, look) => {
    let left;
    const done = await until(async () => {
      await look?.();
      left = [];
      for (const row of (await store.triggers.all()).filter(of)) {
        if ((row.enabled && row.nextAt !== null) || (await store.triggers.pending(row.id)).some((firing) => firing.status === "due")) left.push(row.id);
      }
      return left.length === 0;
    }, 60_000);
    assert.ok(done, `still to fire: ${left}`);
  },
  /** The runner has handed run `runId` every command written before this call: it hands a run's commands on in order, and
   *  answers the one written here, which an agentic run takes none of, by refusing it. */
  atCommands: async (store, runId) => {
    const { id } = await store.command(runId, { kind: "pause", body: {} });
    await until(async () => (await store.commands(runId, 0)).some((row) => row.id === id && row.refused !== null), 30_000, `${runId} handed its commands`);
  },
  /** A look of the server's at the changed runs (jobs/run-change-feed.ts), begun after this call, has ended: what it
   *  tells of them is written. `store` is the server's own. A look reads the feed up to a page that is not full and the
   *  next one begins only once it has ended, so of the third such page read from here on, the look before it began after
   *  this call and is over. A run whose news that look could not tell is left to a later one. */
  atRunChanges: async (store) => {
    const { runs } = store;
    const read = runs.changedSince;
    let looks = 0;
    runs.changedSince = async (...args) => {
      const page = await read.apply(runs, args);
      if (page.changes.length < RUN_CHANGES_PAGE) looks++;
      return page;
    };
    try {
      await until(() => looks >= 3, 30_000, "a look at the changed runs");
    } finally {
      runs.changedSince = read;
    }
  },
};
