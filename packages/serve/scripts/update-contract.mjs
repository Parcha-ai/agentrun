// Fetch the first response from a fresh local server, including the host-specific cookie.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { host, serialize, snapshot } from "../test/served-openapi.mjs";
import { call, serve } from "../test/support.mjs";

const cleanup = [];
try {
  const server = await serve({ after: (fn) => cleanup.push(fn) }, { runner: false, accounts: true, openSetup: true });
  const { status, json } = await call(server.port, { path: "/v2/openapi.json", headers: { host } });
  assert.equal(status, 200);
  assert.ok(json?.openapi && json.paths && json.components?.schemas);
  await writeFile(snapshot, serialize(json));
} finally {
  for (const close of cleanup) await close();
}
