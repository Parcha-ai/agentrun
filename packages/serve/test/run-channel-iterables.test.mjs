// A run's own process gets its claim's browser from the runner across the run channel (run-child-deps.ts computerHere):
// a download's read answers an async generator (the computer package's limitedBytes, Browserbase's), and record answers
// a recording the run's browser tool stops at the session's release (computer-record.ts sessionRecordings). Each row runs
// the same browser in one process and across the channel, through the real consumers (pi-browser's fetchDownloads over
// claimBrowserProvider, sessionRecordings over computerHere), and asks for the same outcome on both sides. An object
// that is not its own async iterator crosses as it always did.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { deserialize } from "node:v8";
import { test } from "node:test";
import { fetchDownloads } from "@parcha/pi-browser";

const { Channel } = await import("../dist/runner/run-channel.js");
const { computerHere } = await import("../dist/runner/run-child-deps.js");
const { sessionRecordings } = await import("../dist/computer-record.js");
const { claimBrowserProvider } = await import("../dist/browser-computer.js");
const { localWorkspace } = await import("../dist/workspace/index.js");
const { downloadsInto } = await import("../dist/tools.js");
const { limitedBytes } = await import("../../computer/dist/browser.js");

/** Two sockets, each delivering what the other writes; `sent` gathers each message the runner's end writes. */
function pair() {
  const ends = [];
  const sent = [];
  let pending = Buffer.alloc(0);
  const make = (self, other) =>
    new Duplex({
      read() {},
      write(chunk, _encoding, done) {
        if (self === 0) {
          pending = Buffer.concat([pending, chunk]);
          while (pending.length >= 4 && pending.length >= 4 + pending.readUInt32BE(0)) {
            const length = pending.readUInt32BE(0);
            sent.push(deserialize(pending.subarray(4, 4 + length)));
            pending = pending.subarray(4 + length);
          }
        }
        setImmediate(() => ends[other].push(chunk));
        done();
      },
      final(done) {
        setImmediate(() => ends[other].push(null));
        done();
      },
    });
  ends.push(make(0, 1), make(1, 0));
  return { ends, sent };
}

/** `value` as the run's process has it: handed by the runner's side of a channel, or as it is in one process. */
async function across(value, logs = []) {
  const { ends, sent } = pair();
  const runner = new Channel(ends[0]);
  const child = new Channel(ends[1]);
  runner.expose("held", async () => value);
  const got = await child.remote("held").get();
  return { got, sent, logs, close: () => (runner.close(), child.close()) };
}

const BYTES = new TextEncoder().encode("name,amount\nacme,12\n");
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** The runner's ClaimBrowser as computer-for-claim.ts makes it: downloads.read answers the computer package's
 *  limitedBytes over the vendor's body, and record a Recording (stop, kept, facts). `body` makes the vendor's bytes. */
function runnerBrowser({ stopped = [], body, record } = {}) {
  async function* standard() {
    yield BYTES.subarray(0, 8);
    yield BYTES.subarray(8);
  }
  return {
    provider: "faux",
    features: {},
    downloads: {
      list: async () => [{ name: "report.csv", sizeBytes: BYTES.length, modifiedAt: "2026-12-15T00:00:00Z" }],
      read: async (_id, name, maxBytes) => limitedBytes((body ?? standard)(), maxBytes, `the download ${JSON.stringify(name)}`),
    },
    record:
      record ??
      ((id) => ({
        stop: async (why) => void stopped.push([id, why]),
        kept: async () => {},
        facts: () => ({ files: [], written: 0, dropped: 0, thinned: 0 }),
      })),
  };
}

/** The claim's browser as the run's loop gets it: in one process, the runner's own; across, computerHere's of the
 *  stand-in the channel made (its log lines gathered). */
async function claimBrowser(browser, crossed) {
  if (!crossed) return { browser, logs: [], sent: [], close: () => {} };
  const made = await across({ computer: { kind: "browser", browser } });
  const logs = [];
  const here = await computerHere(made.got, (line) => logs.push(line));
  return { browser: here.computer.browser, logs, sent: made.sent, close: made.close };
}

const workspace = () => downloadsInto(localWorkspace(mkdtempSync(join(tmpdir(), "run-channel-iterables-"))));
const view = { watch: () => () => {} };

async function downloadsOf(browser) {
  const ws = workspace();
  const got = await fetchDownloads({ provider: claimBrowserProvider(browser), ref: { id: "s1", tag: "t" }, session: "t", workspace: ws });
  const fetched = [];
  for (const file of got.fetched) fetched.push({ name: file.name, sizeBytes: file.sizeBytes, sha256: file.sha256, written: sha(await ws.read(file.path)) });
  return { fetched, skipped: got.skipped };
}

async function both(row) {
  const outcomes = [];
  for (const crossed of [false, true]) outcomes.push(await row(crossed));
  return outcomes;
}

test("a download's bytes cross: the same file, bytes and digest as in one process, nothing skipped", async () => {
  const [local, crossed] = await both(async (isCrossed) => {
    const { browser, close } = await claimBrowser(runnerBrowser(), isCrossed);
    try {
      return await downloadsOf(browser);
    } finally {
      close();
    }
  });
  assert.deepEqual(local.fetched, [{ name: "report.csv", sizeBytes: BYTES.length, sha256: sha(BYTES), written: sha(BYTES) }]);
  assert.deepEqual(local.skipped, []);
  assert.deepEqual(crossed, local);
});

test("a download whose stream fails mid-read is skipped in the same words on both sides", async () => {
  async function* breaks() {
    yield BYTES.subarray(0, 4);
    throw new Error("the vendor's stream broke");
  }
  const [local, crossed] = await both(async (isCrossed) => {
    const { browser, close } = await claimBrowser(runnerBrowser({ body: breaks }), isCrossed);
    try {
      return await downloadsOf(browser);
    } finally {
      close();
    }
  });
  assert.deepEqual(local.fetched, []);
  assert.equal(local.skipped.length, 1);
  assert.match(local.skipped[0].reason, /the vendor's stream broke/);
  assert.deepEqual(crossed, local);
});

test("a read left early (break) ends the runner's generator, as in one process", async () => {
  const [local, crossed] = await both(async (isCrossed) => {
    const seen = { finally: false, chunks: 0 };
    async function* body() {
      try {
        yield BYTES.subarray(0, 4);
        yield BYTES.subarray(4);
      } finally {
        seen.finally = true;
      }
    }
    const { browser, close } = await claimBrowser(runnerBrowser({ body }), isCrossed);
    try {
      for await (const chunk of await browser.downloads.read("s1", "report.csv", 1024)) {
        seen.chunks += chunk.byteLength > 0 ? 1 : 0;
        break;
      }
      return seen;
    } finally {
      close();
    }
  });
  assert.deepEqual(local, { finally: true, chunks: 1 });
  assert.deepEqual(crossed, local);
});

test("a session's recording is stopped at its release, and a relaunch stops the one before it, as in one process", async () => {
  const [local, crossed] = await both(async (isCrossed) => {
    const stopped = [];
    const { browser, logs, close } = await claimBrowser(runnerBrowser({ stopped }), isCrossed);
    try {
      const recordSession = sessionRecordings(view, browser.record);
      await recordSession("t", "s1");
      await recordSession("t", "s2");
      const relaunched = [...stopped];
      await recordSession("t", null);
      return { relaunched, released: stopped, logs };
    } finally {
      close();
    }
  });
  assert.deepEqual(local, { relaunched: [["s1", "released"]], released: [["s1", "released"], ["s2", "released"]], logs: [] });
  assert.deepEqual(crossed, local);
});

test("a recording that never started across the channel is said once at warn, and its release goes on", async () => {
  const { browser, logs, close } = await claimBrowser(
    runnerBrowser({
      record: () => {
        throw new Error("no screen to record");
      },
    }),
    true,
  );
  try {
    const recordSession = sessionRecordings(view, browser.record);
    await recordSession("t", "s1");
    await recordSession("t", null);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /event=browser_recording_failed/);
    assert.match(logs[0], /session=s1/);
    assert.match(logs[0], /step=record/);
    assert.match(logs[0], /no screen to record/);
    assert.match(logs[0], /level=warn/);
  } finally {
    close();
  }
});

test("a recording whose stop fails across the channel is said once at warn, and its release goes on", async () => {
  const { browser, logs, close } = await claimBrowser(
    runnerBrowser({
      record: () => ({
        stop: async () => {
          throw new Error("the recorder would not stop");
        },
      }),
    }),
    true,
  );
  try {
    const recordSession = sessionRecordings(view, browser.record);
    await recordSession("t", "s1");
    await recordSession("t", null);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /event=browser_recording_failed/);
    assert.match(logs[0], /session=s1/);
    assert.match(logs[0], /step=stop/);
    assert.match(logs[0], /the recorder would not stop/);
    assert.match(logs[0], /level=warn/);
  } finally {
    close();
  }
});

test("an object that is not its own async iterator crosses as it always did", async () => {
  class Cursor {
    next() {
      return { done: true, value: undefined };
    }
    return() {
      return { done: true, value: undefined };
    }
    throw(error) {
      throw error;
    }
  }
  class Iterable {
    // An iterable with no next() of its own (a ReadableStream's shape): its iterator is another object.
    async *[Symbol.asyncIterator]() {
      yield 1;
    }
  }
  let getterRan = false;
  class Got {
    next() {
      return { done: true, value: undefined };
    }
    // Symbol.asyncIterator behind a getter: read as a method is read, never run while the value is encoded.
    get [Symbol.asyncIterator]() {
      getterRan = true;
      return function () {
        return this;
      };
    }
  }
  const { got, sent, close } = await across({ cursor: new Cursor(), plain: { next: () => 1 }, iterable: new Iterable(), got: new Got() });
  try {
    assert.equal(got.cursor[Symbol.asyncIterator], undefined);
    assert.equal(typeof got.cursor.next, "function");
    assert.equal(got.plain[Symbol.asyncIterator], undefined);
    assert.equal(typeof got.plain.next, "function");
    assert.equal(got.iterable[Symbol.asyncIterator], undefined);
    assert.deepEqual(Object.keys(got.iterable), []);
    assert.equal(got.got[Symbol.asyncIterator], undefined);
    assert.equal(typeof got.got.next, "function");
    assert.equal(getterRan, false);
    const answer = sent.find((message) => message.t === "ok");
    assert.ok(answer, "the runner answered");
    assert.ok(!JSON.stringify(answer.v).includes('"ai"'), "no tag carries ai");
  } finally {
    close();
  }
});

test("an async generator's stand-in is its own async iterator, and the tag says so", async () => {
  async function* numbers() {
    yield 1;
    yield 2;
  }
  const { got, sent, close } = await across({ numbers: numbers() });
  try {
    assert.equal(got.numbers[Symbol.asyncIterator](), got.numbers);
    assert.equal(Object.getOwnPropertyDescriptor(got.numbers, Symbol.asyncIterator).enumerable, false);
    const seen = [];
    for await (const n of got.numbers) seen.push(n);
    assert.deepEqual(seen, [1, 2]);
    const answer = sent.find((message) => message.t === "ok");
    assert.equal(answer.v.numbers.ai, true);
  } finally {
    close();
  }
});
