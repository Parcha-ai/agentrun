// What a run's folder is searched for and which of its files are clean (workspace/folder-values.ts), over settings kept in
// memory and the Archil fake. The values are fake canaries; no network.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";

const { FOLDER_VALUES_MS, folderValues, nameSum, readClean, removeFolderValues, writeClean } = await import("../dist/workspace/folder-values.js");
const { runKey } = await import("../dist/workspace/paths.js");
const { FakeArchilDisk } = await import("./fixtures/archil-fake.mjs");

const KEY = Buffer.alloc(32, 7);
const [A, B] = ["not-a-secret-canary-values-1", "not-a-secret-canary-values-2"];
const AT = { runId: "r1", agentId: "a", disk: "dsk-1" };
const ROW = "folder_search:r1";
const sum = () => randomBytes(32).toString("hex");

function rows() {
  const text = new Map();
  const same = (key, was) => text.get(key) === JSON.stringify(was);
  const s = {
    text,
    before: () => {},
    get: async (key) => (text.has(key) ? JSON.parse(text.get(key)) : undefined),
    putIfAbsent: async (key, value) => (await s.before("put"), text.has(key) || text.set(key, JSON.stringify(value)), JSON.parse(text.get(key))),
    replaceIf: async (key, was, value) => (await s.before("replace"), same(key, was) && (text.set(key, JSON.stringify(value)), true)),
    remove: async (key) => void text.delete(key),
    all: async ({ prefix }) => [...text].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value: JSON.parse(value) })),
  };
  return s;
}
const make = (settings = rows(), key = KEY) => {
  const clock = { at: 1_000 };
  return { settings, clock, values: folderValues(settings, key, async () => clock.at) };
};

test("values are held sealed, each once, and erased once a search for exactly them is through", async () => {
  const { settings, values } = make();
  assert.deepEqual(await values.read(AT), { state: "none" });
  await values.add(AT, [A]);
  const first = await values.read(AT);
  await values.add(AT, [B, A, ""]);
  const both = await values.read(AT);
  assert.deepEqual([both.state, both.values, both.lost], ["holding", [A, B], false]);
  assert.notEqual(both.mac, first.mac);
  const text = settings.text.get(ROW);
  for (const value of [A, B]) assert.ok(!text.includes(value) && !text.includes(Buffer.from(value).toString("base64").slice(0, 20)));
  assert.equal(await values.through(AT, first.mac), false);
  assert.equal((await values.read(AT)).state, "holding");
  assert.equal(await values.through(AT, both.mac), true);
  assert.deepEqual(await values.read(AT), { state: "through", mac: both.mac });
  assert.equal(JSON.parse(settings.text.get(ROW)).sealed, null);
});

test("a value whose write fails, or never lands, is refused in words without it", async () => {
  const { settings, values } = make();
  settings.before = () => { throw new Error("the store is away"); };
  await assert.rejects(values.add(AT, [A]), /away/);
  settings.before = () => {};
  await values.add(AT, [A]);
  let n = 0;
  settings.before = () => settings.text.set(ROW, JSON.stringify({ ...JSON.parse(settings.text.get(ROW)), until: ++n }));
  await assert.rejects(values.add(AT, [B]), (error) => /kept changing/.test(error.message) && !error.message.includes(B));
});

test("values not searched go on their last day, and the folder never reads as searched from then on", async () => {
  const { settings, clock, values } = make();
  await values.add(AT, [A]);
  assert.deepEqual(await values.expire(), { erased: [], failed: [], holding: ["r1"] });
  await values.ended(AT);
  clock.at += 5;
  await values.ended(AT);
  clock.at = 1_000 + FOLDER_VALUES_MS - 1;
  assert.deepEqual(await values.expire(), { erased: [], failed: [], holding: ["r1"] });
  clock.at += 1;
  settings.before = () => { throw new Error("the store is away"); };
  assert.deepEqual(await values.expire(), { erased: [], failed: ["r1"], holding: [] });
  settings.before = () => {};
  assert.deepEqual(await values.expire(), { erased: ["r1"], failed: [], holding: [] });
  assert.equal(JSON.parse(settings.text.get(ROW)).sealed, null);
  const { state, mac } = await values.read(AT);
  assert.equal(state, "lost");
  assert.equal(await values.through(AT, mac), false);
  await values.add(AT, [B]);
  const later = await values.read(AT);
  assert.deepEqual([later.state, later.values, later.lost], ["holding", [B], true]);
  assert.equal(await values.through(AT, later.mac), false);
});

test("a row of another folder, under another key, or changed by hand does not open, and stays lost", async () => {
  const { settings, values } = make();
  await values.add(AT, [A]);
  assert.equal((await values.read({ ...AT, disk: "dsk-2" })).state, "unreadable");
  assert.equal((await values.read({ ...AT, agentId: "b" })).state, "unreadable");
  assert.equal((await make(settings, Buffer.alloc(32, 8)).values.read(AT)).state, "unreadable");
  const good = JSON.parse(settings.text.get(ROW));
  for (const bad of [{ ...good, mac: sum() }, { ...good, sealed: null }, { ...good, state: "searched" }, { ...good, v: 2 }, null, "x"]) {
    settings.text.set(ROW, JSON.stringify(bad));
    assert.equal((await values.read(AT)).state, "unreadable");
    assert.equal(await values.through(AT, good.mac), false);
  }
  await values.add(AT, [B]);
  assert.equal((await values.read(AT)).lost, true);
  await removeFolderValues(settings, "r1");
  assert.deepEqual(await values.read(AT), { state: "none" });
});

test("a clean list counts for its own folder and its own values alone", async () => {
  const disk = new FakeArchilDisk();
  const [mac, one, two] = [sum(), sum(), sum()];
  assert.equal((await readClean(disk, KEY, AT, mac)).sums.size, 0);
  const list = { sums: new Set([one, two]), found: new Set([sum()]), names: new Set([nameSum("a/b.txt")]) };
  await writeClean(disk, KEY, AT, mac, list);
  assert.deepEqual(await readClean(disk, KEY, AT, mac), list);
  const [[key, kept]] = [...disk.files];
  assert.ok(!key.startsWith(`${runKey("a", "r1")}/`) && !Buffer.from(kept).includes(Buffer.from(one, "hex")));
  disk.files.set(key.replace(mac, one), kept);
  for (const other of [one, two]) assert.equal((await readClean(disk, KEY, AT, other)).sums.size, 0);
  assert.equal((await readClean(disk, Buffer.alloc(32, 8), AT, mac)).sums.size, 0);
  const other = { ...AT, runId: "r2" };
  disk.files.set(key.replace("/r1/", "/r2/"), kept);
  assert.equal((await readClean(disk, KEY, other, mac)).sums.size, 0);
  await writeClean(disk, KEY, AT, mac, { sums: [], found: [], names: [] });
  assert.equal((await readClean(disk, KEY, AT, mac)).sums.size, 0);
  disk.files.set(key, Buffer.from(kept).subarray(0, 40));
  assert.equal((await readClean(disk, KEY, AT, mac)).sums.size, 0);
  await assert.rejects(readClean({ getRangeStream: async function* () { throw Object.assign(new Error("away"), { status: 503 }); } }, KEY, AT, mac), /away/);
});
