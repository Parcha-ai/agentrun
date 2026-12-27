import assert from "node:assert/strict";
import { test } from "node:test";
import { client, PG_URL, serverStoreOnTarget } from "../store-target.mjs";

const beforeUrl = process.env.AGENTRUN_STORE_URL;
const beforeSchema = process.env.AGENTRUN_STORE_SCHEMA;

async function createCurrentSchema() {
  const schema = process.env.AGENTRUN_STORE_SCHEMA;
  assert.ok(schema, "AGENTRUN_STORE_SCHEMA is set");
  assert.equal(process.env.AGENTRUN_STORE_URL, PG_URL);
  process.stdout.write(`schema: ${schema}\n`);
  const c = await client();
  try {
    await c.query(`CREATE SCHEMA ${schema}`);
  } finally {
    await c.end();
  }
  return schema;
}

const made = [];

test("a test that asks for its own store twice with values set beforehand", async () => {
  assert.ok(beforeUrl, "AGENTRUN_STORE_URL was set before the test");
  assert.ok(beforeSchema, "AGENTRUN_STORE_SCHEMA was set before the test");
  await serverStoreOnTarget();
  made.push(await createCurrentSchema());
  await serverStoreOnTarget();
  made.push(await createCurrentSchema());
  assert.notEqual(made[0], made[1]);
});

test("the next test sees the values from before the test and neither schema", async () => {
  assert.equal(process.env.AGENTRUN_STORE_URL, beforeUrl);
  assert.equal(process.env.AGENTRUN_STORE_SCHEMA, beforeSchema);
  const c = await client();
  try {
    const { rows } = await c.query("SELECT nspname FROM pg_namespace WHERE nspname = ANY($1)", [made]);
    assert.deepEqual(rows, []);
  } finally {
    await c.end();
  }
});
