// A provider whose sessions carry no labels of their own (the phone provider) takes a ledger serve backs by the store
// (workspace/computer-ledger.ts), in the shape of the phone provider's `ledger` option (PhoneLedger): put, get, list and
// remove a session's whole entry ({ id, labels, image, deadline }) by its id, one provider's rows only, each entry read
// back as it was put, and still there after a restart (a new store over the same file). The calls are the ones the
// provider makes: put at create and attach, get by id, list filtered by labels, remove at release.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PROVIDERS } from "@parcha/agentrun-computer";
import { computerProviderMakers, storeLedger } from "../dist/workspace/index.js";
import { storeOn } from "./store-helpers.mjs";

const A = { id: "sess-a", labels: { "agentrun.run": "run-1", "agentrun.epoch": "2" }, image: "android-14", deadline: "2026-11-08T21:30:00.000Z" };
const B = { id: "sess-b", labels: { "agentrun.run": "run-2" }, image: "android-14", deadline: "2026-11-08T21:45:00Z" };

test("the store's ledger goes to every provider whose descriptor declares one, as the option it names, and to no other", async () => {
  const made = [];
  const load = async (id, options) => (made.push([id, options]), {});
  const ledger = { list: async () => [] };
  const makers = computerProviderMakers({ load, entries: [{ id: "acme-phones", ledger: { option: "sessions" } }, { id: "acme-boxes" }] });
  await makers["acme-phones"]({ apiKey: "k" }, { ledger });
  await makers["acme-boxes"]({ apiKey: "k" }, { ledger });
  assert.deepEqual(made, [["acme-phones", { apiKey: "k", sessions: ledger }], ["acme-boxes", { apiKey: "k" }]]);
  // The package's own providers: exactly those whose descriptors declare a ledger get one.
  const declared = PROVIDERS.filter((entry) => entry.ledger).map((entry) => entry.id);
  assert.ok(declared.length > 0, "a built-in provider declares a ledger");
  made.length = 0;
  const builtins = computerProviderMakers({ load });
  for (const entry of PROVIDERS) await builtins[entry.id]({}, { ledger });
  assert.deepEqual(made.filter(([, options]) => Object.values(options).includes(ledger)).map(([id]) => id), declared);
});

test("the ledger keeps a provider's whole session entry by its id, read back as put, its rows only", async (t) => {
  const { store } = await storeOn(t);
  const phone = storeLedger(store.computerLedger, "phone-harness");
  const other = storeLedger(store.computerLedger, "other");
  await phone.put(A);
  await phone.put(B);
  await other.put({ ...A, labels: { "agentrun.run": "run-9" } });
  assert.deepEqual(await phone.get("sess-a"), A);
  assert.equal(await phone.get("sess-none"), undefined);
  assert.deepEqual(await phone.list(), [A, B]);
  assert.deepEqual((await phone.list()).filter((one) => one.labels["agentrun.run"] === "run-2").map((one) => one.id), ["sess-b"], "the provider's attach by labels");
  await phone.put({ ...A, deadline: "2026-11-08T22:00:00.000Z" });
  assert.equal((await phone.get("sess-a")).deadline, "2026-11-08T22:00:00.000Z", "a put again replaces it in place");
  await phone.remove("sess-b");
  assert.deepEqual((await phone.list()).map((one) => one.id), ["sess-a"]);
  assert.deepEqual((await other.list()).map((one) => [one.id, one.labels]), [["sess-a", { "agentrun.run": "run-9" }]], "another provider's rows are its own");
});

test("swap puts an entry in place of the one read only while the ledger still keeps that one", async (t) => {
  const { store } = await storeOn(t);
  const ledger = storeLedger(store.computerLedger, "orgo");
  await ledger.put(A);
  const read = await ledger.get("sess-a");
  const next = { ...read, labels: { ...read.labels, "agentrun.epoch": "3" } };
  assert.equal(await ledger.swap(read, next), true, "the entry as read: swapped");
  assert.equal(await ledger.swap(read, { ...read, labels: { ...read.labels, "agentrun.epoch": "1" } }), false, "the same read again: the entry changed since");
  assert.deepEqual(await ledger.get("sess-a"), next);
  assert.equal(await ledger.swap({ ...next, id: "sess-none" }, { ...next, id: "sess-none" }), false, "no such entry: nothing put");
  assert.equal(await ledger.get("sess-none"), undefined);
});

test("claim puts an entry only while the ledger keeps none under its id: of two claims at once, one is put", async (t) => {
  const { store } = await storeOn(t);
  const ledger = storeLedger(store.computerLedger, "phone-harness");
  const other = { ...A, labels: { "agentrun.run": "run-9" } };
  const claims = await Promise.all([ledger.claim(A), ledger.claim(other)]);
  assert.deepEqual(claims.sort(), [false, true], "one claim of the id, never both");
  const kept = await ledger.get("sess-a");
  assert.deepEqual(kept, kept.labels["agentrun.run"] === "run-1" ? A : other, "the kept entry is one claim's, whole");
  assert.equal(await ledger.claim(A), false, "kept already: nothing put");
  await ledger.remove("sess-a");
  assert.equal(await ledger.claim(B), true, "another id");
  assert.equal(await ledger.claim(A), true, "removed: claimed again");
  assert.deepEqual(await ledger.get("sess-a"), A);
});

test("an entry read back is the caller's to change: the ledger's copy stays as put", async (t) => {
  const { store } = await storeOn(t);
  const phone = storeLedger(store.computerLedger, "phone-harness");
  const entry = structuredClone(A);
  await phone.put(entry);
  entry.labels["agentrun.run"] = "changed";
  (await phone.get("sess-a")).labels["agentrun.epoch"] = "changed";
  assert.deepEqual(await phone.get("sess-a"), A);
});

test("a restart keeps the ledger: a new store over the same file still lists the session's entry", async (t) => {
  const first = await storeOn(t);
  await storeLedger(first.store.computerLedger, "phone-harness").put(A);
  await first.store.flush();
  await first.store.close();
  const again = await storeOn(t, { file: first.file });
  assert.deepEqual(await storeLedger(again.store.computerLedger, "phone-harness").list(), [A]);
});

test("a provider's note is a line of the server's log, and none of the folder's token, the view's or the account key is in it, whatever the computer and the vendor printed", async (t) => {
  const { ArchilProvider } = await import("@parcha/agentrun-computer/archil");
  const { DISK, fakeArchil, KEY, REGION } = await import("../../computer/test/fake-archil-sandbox.mjs");
  const token = "tok-archil-folder-0123456789abcdef";
  const viewToken = "tok-archil-view-ro-fedcba9876543210";
  const hex = Buffer.from(token).toString("hex");
  const said = `mount: ${token} then ARCHIL_MOUNT_TOKEN=${viewToken}, "${encodeURIComponent(token)}" ${hex} key ${KEY}: busy`;
  const lines = [];
  t.mock.method(process.stderr, "write", (chunk) => (lines.push(String(chunk)), true));
  const dir = mkdtempSync(join(tmpdir(), "computer-note-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "computerd"), "stand-in");
  const folder = { kind: "archil", disk: DISK, region: REGION, folder: "agents/a1/workspace", token, view: true, viewToken };
  // The computer's helper prints them as it lets the folder go, and as it ends the programs of a paused one.
  for (const [step, end] of [["checkin", "running"], ["end-programs", "stop"]]) {
    const vendor = fakeArchil({ host: { box: { reached: [] }, archil: { [step]: { exitCode: 4, output: said } } } });
    t.after(() => vendor.cleanup());
    let note;
    const makers = computerProviderMakers({ load: async (_id, options) => {
      note = options.onNote;
      return new ArchilProvider({ ...options, Archil: vendor.Archil, daemonPath: join(dir, "computerd"), timeouts: { requestMs: 2_000, createMs: 2_000, uploadMs: 2_000, execMs: 2_000, helloMs: 1_000, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5, listedMs: 500, listedStableMs: 0, mountMs: 2_000 } });
    } });
    const provider = await makers.archil({ apiKey: KEY, region: REGION }, { ledger: storeLedger((await storeOn(t)).store.computerLedger, "archil") });
    const made = await provider.create({ image: "ghcr.io/parcha-ai/agentrun-box:0123456789ab", lifetimeMs: 600_000, network: "none", labels: { "agentrun.run": "r0123456789", "agentrun.epoch": "1" }, mount: folder }, { requestId: `note-${step}` });
    assert.equal(made.ok, true, made.error?.message);
    await made.value.tripwire;
    if (end === "stop") assert.equal((await provider.release(made.value, "stop")).ok, true);
    lines.length = 0;
    assert.equal((await provider.release(made.value, "delete")).ok, true);
    // The vendor's own words, with the key it was asked with in them.
    note({ computer: made.value.ref?.name ?? "computer-x", note: `the vendor refused the call with key ${KEY}` });
    const told = lines.filter((line) => line.includes("event=computer_note"));
    assert.equal(told.length, 2, `${step}: ${lines.join("")}`);
    assert.match(told[0], /was deleted, and .*(not let go cleanly|not all ended).*busy/);
    assert.match(told[1], /the vendor refused the call with key/);
    for (const [what, value] of Object.entries({ token, viewToken, hex, key: KEY })) assert.ok(!lines.join("").includes(value), `${step}: ${what} is in the log`);
  }
});
// Played once more on this commit.
