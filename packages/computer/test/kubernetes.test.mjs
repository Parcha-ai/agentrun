import test from "node:test";
import assert from "node:assert/strict";
import { providerFor } from "../dist/providers.js";
const env = {
 AGENTRUN_KUBERNETES_SERVER: "https://cluster.example.test",
 AGENTRUN_KUBERNETES_OWNER: "test-owner",
 AGENTRUN_KUBERNETES_NAMESPACE: "computers",
 AGENTRUN_KUBERNETES_IMAGE: "example.test/computer@sha256:" + "a".repeat(64),
 AGENTRUN_KUBERNETES_ALLOWED_POOL: "sandbox",
};
const spec = { image: "default", network: "none", lifetimeMs: 120000 };
test("workspace settings cannot choose another pool or a floating image", async () => {
 await assert.rejects(providerFor("kubernetes", {pool:"other",env}), /trusted/);
 await assert.rejects(providerFor("kubernetes", {pool:"sandbox",env:{...env,AGENTRUN_KUBERNETES_IMAGE:"latest"}}), /SHA-256/);
});
test("unsupported computer requests fail before allocation and sync requires a claim epoch", async () => {
 const provider = await providerFor("kubernetes", {pool:"sandbox",env});
 assert.deepEqual(provider.check(spec), []);
 for (const changes of [{user:"root"},{cpus:4},{image:"custom"},{network:"open"},{mount:{kind:"sync"}},{browser:{}},{owner:{agent:"agent"}}]) {
  const result = await provider.create({...spec,...changes},{requestId:"no-allocation"});
  assert.equal(result.ok,false);
  assert.equal(result.error.code,"refused");
 }
});
