import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { startRunnerProcess, watchFloor } from "../dist/runner/main.js";
import { Connection, openSqliteStore, Unanswered } from "../dist/store/index.js";
import { SCHEMA_STATE_MS } from "../dist/store/postgres/store.js";
import { fauxLoops } from "./runner-support.mjs";
import { call, FAUX, scratch, startServe, withEnv } from "./support.mjs";

const target = new URL("postgresql://db.invalid/fake_database");
target.username = "fake_reader";
target.password = randomBytes(16).toString("hex");
const url = target.href;
const refused = (code) => new Error(`store at ${url}`, { cause: Object.assign(new Error(url), { code }) });
const timeout = () => new Unanswered("a read of the schema's version", SCHEMA_STATE_MS);

function warnings(lines) {
  for (const line of lines) {
    for (const part of [url, target.password, target.password.slice(0, 8), "postgresql:", "fake_reader", "db.invalid", "fake_database"]) {
      assert.ok(!line.includes(part), "the log contains no connection details");
    }
  }
  return lines.filter((line) => line.includes("event=store_schema_unread")).map((line) => {
    assert.match(line, /^at=\S+ event=store_schema_unread level=warn /);
    assert.ok(!line.includes("\n"));
    return line.slice(line.indexOf("site="));
  });
}

for (const [cause, failure, fields] of [
  ["refusal", () => refused("42501"), "error=Error timeout=false pg_code=42501"],
  ["timeout", timeout, "error=Unanswered timeout=true"],
]) {
  test(`capabilities omits store_schema on a ${cause}, warns once and reads again`, async (t) => {
    // Give the server a real target name but open only SQLite. Both the error and its cause carry the fake URL.
    withEnv(t, { AGENTRUN_STORE_URL: url, AGENTRUN_STORE_SCHEMA: "probe" });
    const lines = [];
    let reads = 0;
    const server = await startServe({
      data: await scratch(t), port: 0, faux: FAUX, log: (line) => lines.push(line),
      openStore: async (options) => {
        const store = await openSqliteStore(options);
        const read = store.schemaState;
        store.schemaState = async () => {
          if (++reads <= 3) throw failure();
          return read();
        };
        return store;
      },
    });
    t.after(() => server.close());
    const get = () => call(server.port, { path: "/v2/capabilities" });
    for (let i = 0; i < 3; i++) {
      const answer = await get();
      assert.equal(answer.status, 200);
      assert.ok(!Object.hasOwn(answer.json, "store_schema"));
    }
    assert.ok((await get()).json.store_schema);
    assert.deepEqual(warnings(lines), [`site=capabilities schema=probe ${fields}`]);
  });
}

test("the floor retries failed reads, warns once per cause and still stops on a raised floor", async (t) => {
  const lines = [];
  let reads = 0;
  const store = {
    async schemaState() {
      if (++reads <= 3) throw refused("42501");
      if (reads <= 5) throw timeout();
      if (reads === 6) throw refused("42P01");
      return { version: 2, runnerFloor: 2, known: 1 };
    },
  };
  t.mock.timers.enable({ apis: ["setInterval"] });
  const floor = watchFloor(store, 1, 100, { warn: (line) => lines.push(line), schemaName: "probe" });
  t.after(() => floor.stop());
  for (let i = 0; i < 9; i++) {
    t.mock.timers.tick(100);
    await nextTurn();
  }
  assert.equal(reads, 7);
  assert.match(await floor.outdated, /runner floor rose to 2/);
  assert.deepEqual(warnings(lines), [
    "site=floor_watch schema=probe error=Error timeout=false pg_code=42501",
    "site=floor_watch schema=probe error=Unanswered timeout=true",
    "site=floor_watch schema=probe error=Error timeout=false pg_code=42P01",
  ]);
});

test("a failed schema read after opening the runner store warns without preventing startup", async (t) => {
  const dataDir = await scratch(t);
  await (await openSqliteStore({ dataDir, role: "server" })).close();
  const lines = [];
  // Allow the runner's mandatory open check. Fail only the next read, the optional startup report.
  const get = Connection.prototype.get;
  let reads = 0;
  t.mock.method(Connection.prototype, "get", async function (sql, ...args) {
    if (sql.startsWith("SELECT schema_version FROM store_meta") && ++reads === 2) throw new TypeError(url);
    return get.call(this, sql, ...args);
  });
  const runner = await startRunnerProcess({
    dataDir, loops: 1, name: "schema-reader", createLoop: fauxLoops().createLoop,
    env: { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") },
    warn: (line) => lines.push(line),
  });
  t.after(() => runner.close());
  assert.equal(runner.store.kind, "sqlite");
  assert.deepEqual(warnings(lines), ["site=startup schema=main error=TypeError timeout=false"]);
});

test("floor warnings remember the last 32 distinct keys across watches, separated by schema", async (t) => {
  const lines = [];
  t.mock.timers.enable({ apis: ["setInterval"] });
  async function read(schemaName, code) {
    const store = { schemaState: async () => { throw Object.assign(new Error(url), { code }); } };
    const floor = watchFloor(store, 1, 100, { schemaName, warn: (line) => lines.push(line) });
    t.mock.timers.tick(100);
    await nextTurn();
    floor.stop();
  }
  await read("first", "P0001");
  await read("second", "P0001");
  await read("first", "P0001");
  assert.equal(warnings(lines).length, 2);
  for (let i = 2; i <= 31; i++) await read("second", `P${String(i).padStart(4, "0")}`);
  await read("first", "P0001");
  assert.equal(lines.length, 32);
  await read("second", "P0032");
  await read("first", "P0001");
  assert.equal(lines.length, 34);
  assert.equal(warnings(lines).at(-1), "site=floor_watch schema=first error=Error timeout=false pg_code=P0001");
});
