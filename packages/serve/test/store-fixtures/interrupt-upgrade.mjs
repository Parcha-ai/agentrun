import assert from "node:assert/strict";
import { once } from "node:events";
import { Connection, openSqliteStore } from "../../dist/store/index.js";
import { RUNS_FETCH_GROUP } from "../../dist/store/schema.js";

const [dataDir, checkpoint] = process.argv.slice(2);
async function park() {
  const disconnected = once(process, "disconnect");
  process.send(checkpoint);
  await disconnected;
}

if (checkpoint === "fetch_group") {
  const write = Connection.prototype.write;
  Connection.prototype.write = async function (statements, options) {
    const result = await write.call(this, statements, options);
    if (statements.some(({ sql }) => sql === RUNS_FETCH_GROUP)) {
      assert.equal(options.full, true);
      await park();
    }
    return result;
  };
} else {
  const get = Connection.prototype.get;
  Connection.prototype.get = async function (sql, ...params) {
    const result = await get.call(this, sql, ...params);
    if (sql.startsWith("SELECT ledger_backfilled AS whole,")) await park();
    return result;
  };
}

await (await openSqliteStore({ dataDir })).close();
throw new Error(`The server opened without its ${checkpoint} checkpoint`);
