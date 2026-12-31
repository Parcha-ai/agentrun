// A run that carries its own tool keys (claim-secrets.ts: a research run's web key) has every journal commit cut of them
// as its runner writes it (runner.ts fenced). The cut is in place: text that holds no carried key is written as it came.
// A CLI harness's native journal keeps a record over 32 KiB as pieces (kernel.blob) named by its text's sha256, and the
// next drive reads them back against that name: a follow-up turn's drive, or one rebuilt after a lost link. A Codex
// rollout line holding a tool's compact JSON output runs 8,192 characters and more with no whitespace. The cut used to put
// such a run as "[redacted]" whole, so the pieces no longer hashed to their name and the next drive failed with "journal
// blob ... is missing" on a run that carried no key in that line at all, and a line kept inline lost the same run with
// no error at all. A line that does hold a carried key is still cut, and no carried key reaches the store. The run's
// sessions hand their native journals the same cut (adapter-loop.ts, carriedRecordCut), so a line that holds a key is cut
// before the journal names it, and reads back cut; the runner's own cut then finds nothing more in it.
// Keys are made at run time, never real.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openDrive } from "@parcha/agentrun-kernel/kernel";
import { NativeJournal, readJournal } from "@parcha/agentrun-kernel/process";
import { queue, release, stores } from "./runner-support.mjs";
import { onPostgres } from "./store-target.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { journalSessions } = await import("../dist/runner/sessions.js");
const { carriedRecordCut, heldRedactor, secretRedactor } = await import("../dist/runner/redact.js");

const RUN = "run-1";
const KEY = "session:run-1";
const STREAM = "rollout:thread-1";
const TIMING = { leaseMs: 60_000, renewEveryMs: 20_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 };

/** A Codex rollout line as its tail reads it: a tool's output of compact JSON, `rows` rows of it. */
const outputLine = (rows, extra = "") =>
  JSON.stringify({
    timestamp: "2026-12-04T18:12:00.000Z",
    type: "response_item",
    payload: { type: "function_call_output", call_id: "call_1", output: JSON.stringify(Array.from({ length: rows }, (_, i) => ({ id: i, url: `https://example.com/item/${i}`, title: `item-${i}` }))) + extra },
  });

/** Runs one claim of RUN, which carries `carried`, whose loop writes `lines` to a native journal and reads them back on a
 *  fresh drive: what it saw (how many lines are blobs, the lines read back or the read's error), and whether any of the
 *  store's files holds `carried` or `control` as written (SQLite only: on Postgres, undefined). */
async function writeThenRead(t, carried, lines, control, { journalCut = true, pieceChars } = {}) {
  const opened = await stores({ runners: 1 });
  await queue(opened.server, RUN);
  const redact = heldRedactor(secretRedactor([]));
  // As the claim carries a run's own tool keys before its loop starts (claim-secrets.ts).
  redact.carry(RUN, [carried]);
  const seen = { commits: [] };
  // Each commit the runner is handed, as the blob pieces in it (their hash and piece): what its cut reads together.
  const store = opened.runners[0];
  const journalOf = store.journal.bind(store);
  store.journal = (claim) => {
    const journal = journalOf(claim);
    return new Proxy(journal, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (property !== "commit") return typeof value === "function" ? value.bind(target) : value;
        return (...args) => {
          const pieces = [];
          const walk = (one) => {
            if (Array.isArray(one)) return one.forEach(walk);
            if (one && typeof one === "object") {
              if (one.kind === "kernel.blob" && typeof one.data?.hash === "string") pieces.push({ hash: one.data.hash, piece: one.data.piece, count: one.data.count });
              else Object.values(one).forEach(walk);
            }
          };
          walk(args[0]);
          if (pieces.length) seen.commits.push(pieces);
          return value.apply(target, args);
        };
      },
    });
  };
  const createLoop = (deps) => ({
    async start(claim) {
      const harness = await Harness.open(deps.journal(claim), { models: createModels(), registry: createRegistry(), onReport: () => {} }, ctx);
      try {
        // As the adapter loop opens the run's sessions: each writer hands its native journal the run's carried cut.
        const sessions = journalSessions(harness, ctx, { flush: () => deps.flush(), ...(journalCut ? { cut: carriedRecordCut(redact, claim.runId) } : {}) });
        // The turn that mirrors the rollout: its drive's journal writes each line.
        const first = await openDrive({ writer: await sessions.open(KEY), signal: deps.signal });
        const journal = new NativeJournal(first, pieceChars ? { blobPieceChars: pieceChars } : {});
        for (const line of lines) journal.append(STREAM, line);
        await journal.flush();
        seen.blobs = journal.records(STREAM).filter((record) => record.blob).length;
        // The next turn's drive, opened again on the session as the store holds it: the rollout it resumes Codex from.
        const next = await openDrive({ writer: await sessions.open(KEY), signal: deps.signal });
        // Each blob's pieces as the store holds them, joined in order: what a reader would get, whatever their name.
        const pieces = (await next.world.store.read()).filter((record) => record.kind === "kernel.blob").map((record) => record.data);
        seen.joined = [...new Set(pieces.map((piece) => piece.hash))].map((hash) => pieces.filter((piece) => piece.hash === hash).sort((a, b) => a.piece - b.piece).map((piece) => piece.text).join(""));
        try {
          seen.read = (await readJournal(next, STREAM)).map((record) => record.data);
        } catch (error) {
          seen.error = String(error?.message ?? error);
        }
      } finally {
        await harness.close(ctx);
      }
      return { state: "ended" };
    },
    async command() {
      return { refused: "no commands here" };
    },
    async stop() {},
  });
  let released = () => {};
  const releasedNow = new Promise((resolve) => (released = resolve));
  const runner = startRunner({ store, createLoop, name: "runner-a", redact, ...TIMING, onEvent: (event) => (event.type === "released" || event.type === "claim-lost") && released() });
  t.after(async () => {
    await runner.close();
    await release(opened);
  });
  await releasedNow;
  if (!opened.file.startsWith("pg:")) {
    const dir = dirname(opened.file);
    const bytes = readdirSync(dir).map((name) => readFileSync(join(dir, name)).toString("latin1")).join("\n");
    seen.stored = { carried: bytes.includes(carried), control: bytes.includes(control) };
  }
  assert.ok(seen.stored || onPostgres, "the store's files were read");
  return seen;
}

/** A key made at run time, never real. */
const madeKey = () => ["not-a-secret", "carried", randomBytes(6).toString("hex")].join("-");

test("a run carrying its own key: a native journal record kept as a blob reads back whole on the next drive, and a record holding the key is still cut", async (t) => {
  const carried = madeKey();
  // Over 32 KiB, so the journal keeps it as a blob; no whitespace from its output's start to its end.
  const big = outputLine(500);
  // Under 32 KiB, so it stays inline, with the carried key in its output.
  const keyed = outputLine(20, ` key=${carried}`);
  assert.ok(JSON.stringify(big).length > 32 * 1024 && JSON.stringify(keyed).length < 32 * 1024);
  const seen = await writeThenRead(t, carried, [big, keyed], "item-499");
  assert.equal(seen.blobs, 1, "the long line is kept as a blob, the short one inline");
  assert.equal(seen.error, undefined, `the next drive reads the rollout back: ${seen.error}`);
  assert.equal(seen.read?.[0], big, "the blob's line as the CLI wrote it, byte for byte");
  assert.ok(!seen.read[1].includes(carried), "the carried key is cut from the line that held it");
  assert.equal(seen.read[1], keyed.replace(carried, "[redacted]"), "in place: the rest of that line as it was");
  if (seen.stored) assert.deepEqual(seen.stored, { carried: false, control: true }, "the store holds the blob's text as written, and the key nowhere");
});

test("a run carrying its own key: a line kept inline with a run of 8,192 characters and more and no whitespace reads back byte for byte", async (t) => {
  const carried = madeKey();
  const long = outputLine(150);
  const run = long.slice(long.indexOf('"output"')).search(/\s/);
  assert.ok(run === -1 && long.length > 9000 && JSON.stringify(long).length < 32 * 1024, "one unbroken run over 8,192 characters, kept inline");
  const seen = await writeThenRead(t, carried, [long], "item-149");
  assert.equal(seen.blobs, 0, "the line stays inline");
  assert.equal(seen.error, undefined, `the next drive reads the rollout back: ${seen.error}`);
  assert.equal(seen.read?.[0], long, "the line as the CLI wrote it, byte for byte");
  if (seen.stored) assert.deepEqual(seen.stored, { carried: false, control: true });
});

test("a run carrying its own key: a line kept as a blob that holds the key is cut before it is named, and reads back cut", async (t) => {
  const carried = madeKey();
  // A tool's error that echoes the URL it called, the key in its query string, after a long output.
  const big = outputLine(500, ` GET https://api.example.com/search?q=x&key=${carried} 403`);
  assert.ok(JSON.stringify(big).length > 32 * 1024);
  const seen = await writeThenRead(t, carried, [big], "item-499");
  assert.equal(seen.blobs, 1);
  if (seen.stored) assert.deepEqual(seen.stored, { carried: false, control: true }, "no piece in the store holds the key");
  // Named by its cut text, and stored as that text: the runner's second cut found nothing more to cut.
  assert.equal(seen.error, undefined, `the next drive reads the rollout back: ${seen.error}`);
  assert.equal(seen.read?.[0], big.replace(carried, "[redacted]"), "the line with the key cut in place, the rest as written");
});

test("a run carrying its own key: a line past the cut's read bound (more percent escapes than it reads) is withheld, key or not, and reads back as the line it was", async (t) => {
  const carried = madeKey();
  const { PERCENT_CAP } = await import("../dist/runner/redact.js");
  // No carried key in it; the cut cannot read that many escapes, so it cannot show none of them spells the key.
  const marker = `marker-${randomBytes(6).toString("hex")}`;
  const escaped = outputLine(1, ` ${marker} ${"%41".repeat(PERCENT_CAP + 1)}`);
  const seen = await writeThenRead(t, carried, [escaped], marker);
  assert.equal(seen.blobs, 0, "withheld before it is named, it is short enough to stay inline");
  if (seen.stored) assert.deepEqual(seen.stored, { carried: false, control: false }, "none of the line reaches the store");
  assert.equal(seen.error, undefined, `the next drive reads the rollout back: ${seen.error}`);
  const line = JSON.parse(escaped);
  assert.deepEqual(JSON.parse(seen.read?.[0]), { ...line, payload: { ...line.payload, output: "[redacted]" } }, "the output, withheld whole");
});

/** A rollout line of `rows` of a tool's output with `key` put so it straddles the first blob piece boundary (2 MiB of
 *  the record's JSON text), compact or spaced. */
function straddling(key, spaced) {
  const items = [];
  for (let i = 0; JSON.stringify(items).length < 2 * 1024 * 1024 + 100_000; i++) {
    for (let j = 0; j < 500; j++, i++) items.push({ id: i, title: spaced ? `result number ${i} about things` : `result_${i}_about_things`, url: `https://example.com/p/${i}` });
  }
  const line = JSON.stringify({ type: "response_item", payload: { type: "function_call_output", output: JSON.stringify(items) } });
  // The record's text is the line JSON-escaped: the place in the line whose escaped head is half the key short of 2 MiB.
  const PIECE = 2 * 1024 * 1024;
  const headOf = (at) => JSON.stringify(line.slice(0, at)).length - 1;
  let low = 0;
  let high = line.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (headOf(mid) <= PIECE - Math.floor(key.length / 2)) low = mid;
    else high = mid - 1;
  }
  const out = line.slice(0, low) + key + line.slice(low);
  const text = JSON.stringify(out);
  assert.ok(text.includes(key) && !text.slice(0, PIECE).includes(key) && !text.slice(PIECE).includes(key), "the key straddles the first piece boundary");
  return out;
}
const SHAPED = { tvly: () => `tvly-dev-${randomBytes(14).toString("hex")}`, sk: () => `sk-proj-${randomBytes(24).toString("hex")}` };

for (const [what, shape, spaced] of [["compact", "tvly", false], ["spaced", "sk", true]]) {
  test(`a run carrying its own key: a ${what} line over 2 MiB with the key across its first piece boundary is cut before it is named, reads back cut, and no piece holds the key`, async (t) => {
    const carried = SHAPED[shape]();
    const line = straddling(carried, spaced);
    const seen = await writeThenRead(t, carried, [line], "result");
    assert.equal(seen.blobs, 1);
    if (seen.stored) assert.deepEqual(seen.stored, { carried: false, control: true }, "no piece in the store holds the key");
    assert.equal(seen.error, undefined, `the next drive reads the rollout back: ${seen.error}`);
    assert.equal(seen.read?.[0], line.replace(carried, "[redacted]"));
  });
}

test("a run carrying its own key, its journal handed no cut: the runner cuts a key across a blob's piece boundary from the pieces read as one record, and the read fails closed", async (t) => {
  const carried = SHAPED.sk();
  const line = straddling(carried, false);
  const seen = await writeThenRead(t, carried, [line], "result", { journalCut: false });
  assert.equal(seen.blobs, 1);
  if (seen.stored) assert.deepEqual(seen.stored, { carried: false, control: true }, "no piece in the store holds the key, nor either half of it whole");
  assert.match(seen.error ?? "", /pieces no longer join to text with that hash/);
});

test("a run carrying its own key, its journal handed no cut: a key split 7/7 by a blob's piece boundary, each half shorter than FRAGMENT_MIN, is cut by the runner reading the pieces as one record", async (t) => {
  // 14 characters, so the boundary leaves 7 on each side: no end of either piece is a piece of the key long enough to cut.
  const carried = `xk${randomBytes(6).toString("hex")}`;
  assert.equal(carried.length, 14);
  const line = straddling(carried, false);
  const text = JSON.stringify(line);
  const at = text.indexOf(carried);
  assert.equal(2 * 1024 * 1024 - at, 7, "the boundary splits the key 7/7");
  const seen = await writeThenRead(t, carried, [line], "result", { journalCut: false });
  assert.equal(seen.blobs, 1);
  assert.equal(seen.joined?.length, 1);
  assert.ok(!seen.joined[0].includes(carried), "the store's pieces, joined, hold no whole key");
  assert.ok(!(seen.read ?? []).some((read) => String(read).includes(carried)), "nothing read back holds the key");
  assert.match(seen.error ?? "", /pieces no longer join to text with that hash/, "the read fails closed");
});

test("every piece of a blob reaches the runner in one commit, so its cut reads the record whole and never reads a piece's end as a text's end", async (t) => {
  // The runner cuts a blob's pieces as one record only where they are all in the commit it is handed (redact.ts
  // cutCarriedWrites); pieces split across commits would each be cut alone, and a piece that ends in a carried key's head
  // in text that holds no key would be cut and no longer join to its name. Pinned here: one blob of four pieces, and two
  // blobs, each all in one commit.
  const carried = madeKey();
  const seen = await writeThenRead(t, carried, [outputLine(500), outputLine(400)], "item-399", { pieceChars: 10_000 });
  assert.equal(seen.error, undefined, seen.error);
  const byHash = new Map();
  for (const [at, pieces] of seen.commits.entries()) for (const piece of pieces) byHash.set(piece.hash, [...(byHash.get(piece.hash) ?? []), { at, ...piece }]);
  assert.equal(byHash.size, 2, "two blobs");
  for (const [hash, pieces] of byHash) {
    assert.ok(pieces[0].count >= 3, `blob ${hash.slice(0, 8)} has several pieces`);
    assert.equal(new Set(pieces.map((piece) => piece.at)).size, 1, `blob ${hash.slice(0, 8)}: all ${pieces[0].count} pieces in one commit`);
    assert.deepEqual(pieces.map((piece) => piece.piece).sort((a, b) => a - b), Array.from({ length: pieces[0].count }, (_, i) => i));
  }
});
