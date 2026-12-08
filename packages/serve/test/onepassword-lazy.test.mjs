// A server with no 1Password connected never loads the SDK (its core is 15 MB of WebAssembly): not at start, not for a
// run, not for Settings → API Keys. In a file of its own, so this process has loaded nothing of it before; the last
// case loads it through a save, which proves the probe sees it when it is loaded.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { test } from "node:test";
import { sdkLoadCount } from "../dist/onepassword/vault.js";
import { onePasswordFixture } from "./fixtures/onepassword.mjs";
import { agent, follow, scratch, serve, withEnv } from "./support.mjs";

const require = createRequire(import.meta.url);
/** Whether any file of the SDK or its core is in this process's module cache (an ESM import of the CommonJS SDK puts its
 *  files there too). */
const sdkLoaded = () => Object.keys(require.cache).some((path) => path.includes("@1password"));

test("a server with no connection serves, runs and lists its keys without ever loading the SDK", async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") }, ["AGENTRUN_SEAL_KEY", "AGENTRUN_1PASSWORD_FAKE", "OP_SERVICE_ACCOUNT_TOKEN"]);
  const { api } = await serve(t);
  assert.equal((await api("POST", "/agents", agent("lazy"))).status, 201);
  const started = await api("POST", "/agents/lazy/runs", { input: { content: "Answer soon." } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  await follow(api, started.body.run_id, ["completed"]);
  assert.equal((await api("GET", "/settings/tool-keys")).status, 200);
  assert.equal(sdkLoadCount(), 0);
  assert.equal(sdkLoaded(), false, "no file of @1password/sdk is loaded");
});

test("saving a token loads it (the probe above would see it)", async (t) => {
  const fx = onePasswordFixture(await scratch(t));
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), AGENTRUN_1PASSWORD_FAKE: fx.path }, ["AGENTRUN_SEAL_KEY", "AGENTRUN_1PASSWORD_FAKE", "OP_SERVICE_ACCOUNT_TOKEN"]);
  const { api } = await serve(t);
  assert.equal((await api("PUT", "/settings/tool-keys/onepassword", { values: { OP_SERVICE_ACCOUNT_TOKEN: fx.token } })).status, 204);
  assert.equal(sdkLoaded(), true);
});
