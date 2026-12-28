import assert from "node:assert/strict";
import { test } from "node:test";
import { client, PG_URL, serverStoreOnTarget } from "../store-target.mjs";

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

test("a test that asks for its own store twice", async () => {
  await serverStoreOnTarget();
  made.push(await createCurrentSchema());
  await serverStoreOnTarget();
  made.push(await createCurrentSchema());
  assert.notEqual(made[0], made[1]);
});

test("the next test sees neither setting and neither schema", async () => {
  assert.equal(process.env.AGENTRUN_STORE_URL, undefined);
  assert.equal(process.env.AGENTRUN_STORE_SCHEMA, undefined);
  const c = await client();
  try {
    const { rows } = await c.query("SELECT nspname FROM pg_namespace WHERE nspname = ANY($1)", [made]);
    assert.deepEqual(rows, []);
  } finally {
    await c.end();
  }
});
