// The store's computers that belong to one person in one workspace: a code is made for its person and pairs a computer for
// them alone, one code at a time, good once until it expires; every read and removal names the owner, and no reader of
// the operator's own computers meets one. On SQLite, and on Postgres when AGENTRUN_TEST_PG_URL is set.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { openSqliteStore } from "../dist/store/index.js";
import { storeOn } from "./store-helpers.mjs";
import { sqliteOnly } from "./store-target.mjs";
import { scratch } from "./support.mjs";

const HELLO = { protocol: "0.2", version: "0.2.0", os: "windows", kind: "desktop", arch: "x64", groups: ["screen"] };
const computer = (id) => ({ id, name: `${id}'s PC`, hello: HELLO, labels: {}, tokenSha256: `token-${id}` });
const ADA = { workspace: "team:one", person: "user:ada" };
const others = { "another person": { ...ADA, person: "user:bo" }, "another workspace": { ...ADA, workspace: "team:two" } };
const codeFor = (store, clock, code, owner = ADA, ms = 60_000) =>
  store.ownedComputers.addCode({ id: `pairing-${code}`, codeSha256: code, expiresAt: clock.now + ms, owner, account: "ada@example.com", place: "One" });

test("a code tells whose it is without being used, and pairs one computer, for that person in that workspace alone", async (t) => {
  const { store, clock } = await storeOn(t);
  const owned = store.ownedComputers;
  await codeFor(store, clock, "code-a");
  for (let asked = 0; asked < 2; asked += 1) assert.deepEqual(await owned.codeFor("code-a"), { owner: ADA, account: "ada@example.com", place: "One" });
  for (const [who, owner] of Object.entries(others)) assert.equal(await owned.pair("code-a", owner, computer("cmp-x")), false, `not for ${who}`);
  assert.ok(await owned.codeFor("code-a"), "a refused pairing leaves the code");
  const both = await Promise.all([owned.pair("code-a", ADA, computer("cmp-a")), owned.pair("code-a", ADA, computer("cmp-b"))]);
  assert.equal(both.filter(Boolean).length, 1, "one of two at once wins");
  assert.equal(await owned.codeFor("code-a"), undefined, "a used code tells nothing");
  const [row, ...rest] = await owned.list(ADA);
  assert.deepEqual(rest, []);
  assert.deepEqual([row.id, row.owner, row.pairingId, row.hello], [both[0] ? "cmp-a" : "cmp-b", ADA, "pairing-code-a", HELLO]);
});

test("a code ends at its time, and at the next one made for the same person and workspace, not at anybody else's", async (t) => {
  const { store, clock } = await storeOn(t);
  const owned = store.ownedComputers;
  await codeFor(store, clock, "first");
  await codeFor(store, clock, "theirs", others["another person"]);
  await codeFor(store, clock, "second");
  assert.equal(await owned.pair("first", ADA, computer("cmp-a")), false);
  assert.ok(await owned.codeFor("theirs"));
  clock.now += 60_000;
  assert.equal(await owned.codeFor("second"), undefined);
  assert.equal(await owned.pair("second", ADA, computer("cmp-a")), false);
  assert.deepEqual(await owned.list(ADA), []);
});

test("a computer is listed and removed by its owner alone, and a removed one's token is dead", async (t) => {
  const { store, clock } = await storeOn(t);
  const owned = store.ownedComputers;
  await codeFor(store, clock, "code");
  await owned.pair("code", ADA, computer("cmp-a"));
  await owned.seen("cmp-a", { ...HELLO, version: "0.3.0" });
  assert.deepEqual([(await owned.byToken("token-cmp-a")).driver, (await owned.get("cmp-a")).seenAt], ["0.3.0", clock.now]);
  assert.deepEqual([...await owned.names(["cmp-a", "cmp-none"])], [["cmp-a", "cmp-a's PC"]]);
  for (const [who, owner] of Object.entries(others)) {
    assert.deepEqual(await owned.list(owner), [], `${who} lists none`);
    assert.equal(await owned.revoke("cmp-a", owner), false, `${who} removes none`);
    assert.deepEqual(await owned.withdraw(owner), []);
  }
  assert.equal(await owned.revoke("cmp-a", ADA), true);
  assert.equal(await owned.revoke("cmp-a", ADA), false, "once");
  assert.equal(await owned.byToken("token-cmp-a"), undefined);
  assert.equal((await owned.names(["cmp-a"])).size, 0);
  assert.equal((await owned.get("cmp-a")).revokedAt, clock.now);
});

test("a withdrawal removes every computer of that person in that workspace and their unused code, and nobody else's", async (t) => {
  const { store, clock } = await storeOn(t);
  const owned = store.ownedComputers;
  const bo = others["another person"];
  for (const [id, owner] of [["cmp-a", ADA], ["cmp-b", ADA], ["cmp-c", bo]]) {
    await codeFor(store, clock, id, owner);
    await owned.pair(id, owner, computer(id));
  }
  await codeFor(store, clock, "unused");
  await codeFor(store, clock, "bo's", bo);
  assert.deepEqual((await owned.withdraw(ADA)).map(({ id }) => id).sort(), ["cmp-a", "cmp-b"]);
  assert.equal(await owned.pair("unused", ADA, computer("cmp-d")), false);
  assert.deepEqual([await owned.list(ADA), (await owned.list(bo)).length], [[], 1]);
  assert.ok(await owned.codeFor("bo's"));
});

test("a withdrawal clears what the computers said of themselves from the store's files, of one removed before too", sqliteOnly("a store's files"), async (t) => {
  const data = await scratch(t);
  const store = await openSqliteStore({ dataDir: data });
  t.after(() => store.close());
  const owned = store.ownedComputers;
  const clock = { now: Date.now() };
  const held = (word) => ["store.sqlite", "store.sqlite-wal"].map((name) => join(data, name)).filter((file) => existsSync(file) && readFileSync(file).includes(word));
  for (const id of ["cmp-earlier", "cmp-kept"]) {
    await codeFor(store, clock, id);
    await owned.pair(id, ADA, { ...computer(id), name: `NAME-${id}`, hello: { ...HELLO, device: `DEVICE-${id}` } });
  }
  await owned.revoke("cmp-earlier", ADA);
  await store.ownedComputers.addCode({ id: "unused", codeSha256: "unused", expiresAt: clock.now + 60_000, owner: ADA, account: "ACCOUNT-ada", place: "One" });
  const words = ["NAME-cmp-earlier", "DEVICE-cmp-earlier", "NAME-cmp-kept", "DEVICE-cmp-kept", "ACCOUNT-ada"];
  for (const word of words) assert.notDeepEqual(held(word), [], `${word} is there before`);
  await owned.withdraw(ADA);
  for (const word of words) assert.deepEqual(held(word), [], word);
  assert.deepEqual((await owned.get("cmp-earlier")).owner, ADA);
});

test("the operator's computers and a person's never meet: neither's reads, codes or removals reach the other's", async (t) => {
  const { store, clock } = await storeOn(t);
  const { ownedComputers: owned, pairedComputers: paired } = store;
  await codeFor(store, clock, "hers");
  await paired.addCode("pairing", "operator's", clock.now + 60_000);
  assert.equal(await paired.pair("hers", computer("cmp-x")), false);
  assert.equal(await owned.codeFor("operator's"), undefined);
  assert.equal(await owned.pair("operator's", ADA, computer("cmp-x")), false);
  await owned.pair("hers", ADA, computer("cmp-a"));
  await paired.pair("operator's", computer("cmp-o"));
  assert.deepEqual([await paired.get("cmp-a"), await paired.byToken("token-cmp-a"), await paired.revoke("cmp-a")], [undefined, undefined, false]);
  assert.deepEqual([await owned.get("cmp-o"), await owned.byToken("token-cmp-o"), await owned.revoke("cmp-o", ADA)], [undefined, undefined, false]);
  assert.deepEqual([(await paired.list()).map(({ id }) => id), (await owned.list(ADA)).map(({ id }) => id)], [["cmp-o"], ["cmp-a"]]);
});
