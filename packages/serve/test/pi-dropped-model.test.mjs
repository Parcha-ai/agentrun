// An agent saved on a model pi-ai's catalog no longer lists (Amazon Bedrock's Claude ids without a region went in pi
// 1.12.0): a run of it is refused by the model's name before anything starts, so nothing is paid. The agent is saved
// while the server sits behind a model gateway, which takes any id, as one saved on an earlier release would stand.
// No network: nothing is sent, the keys are dummies.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { agent, scratch, serve, withEnv } from "./support.mjs";

const MODEL = "amazon-bedrock/anthropic.claude-fable-5-2";
const NAMES = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AWS_BEARER_TOKEN_BEDROCK", "AWS_REGION"];

test("a run of a saved agent whose model the catalog no longer lists is refused by the model's name, and no run is made", { timeout: 60_000 }, async (t) => {
  const data = join(await scratch(t), "agents");
  withEnv(t, { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1", AGENT_MODEL_API_KEY: "dummy", AGENT_MODEL_PRICE: "1,1,1" }, NAMES);
  const before = await serve(t, { faux: undefined, data });
  const saved = await before.api("POST", "/agents", agent("saved-before", { model: MODEL }));
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  await before.close();

  withEnv(t, { AWS_BEARER_TOKEN_BEDROCK: "dummy", AWS_REGION: "us-east-1" }, NAMES);
  const { api } = await serve(t, { faux: undefined, data });
  const refused = await api("POST", "/agents/saved-before/runs", { input: { content: "hi" } });
  assert.deepEqual([refused.status, refused.body.error?.code], [409, "agent_not_runnable"], JSON.stringify(refused.body));
  assert.ok(refused.body.error.message.includes(`${MODEL} is not a model pi runs here`), refused.body.error.message);
  assert.deepEqual((await api("GET", "/runs")).body.runs, []);
});
