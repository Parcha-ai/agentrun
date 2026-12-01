// codex at its pinned Codex CLI (run-adapters-codex binary.ts), through serve's runner and its model gateway: the
// host-isolation suite (engine.mjs). Its positive control starts the same pinned binary as a person would (`codex exec`),
// in a planted folder, on the runner's own HOME and environment, its model the same fake: the plants must fire there.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { codexBinary } from "@parcha/agentrun-harness-codex";
import { hostIsolationSuite, runToEnd } from "./engine.mjs";
import { plantAt, projectPlants } from "./plants.mjs";

const MODEL = "gpt-test";

hostIsolationSuite({
  harness: "codex",
  definition: { harness: "codex" },
  env: (model) => ({ AGENT_MODEL_BASE_URL: model.url, AGENT_MODEL: MODEL, AGENT_MODEL_API_KEY: "fake-test-key", AGENT_MODEL_PRICE: "1,2,0.5" }),
  control: async ({ lay, model }) => {
    const cwd = join(lay.root, "control", "work");
    mkdirSync(cwd, { recursive: true });
    lay.plants.push(...plantAt(cwd, projectPlants(lay.mark, "control")));
    const provider = `model_providers.fake={name="fake",base_url="${model.url}/v1",wire_api="responses",env_key="FAKE_MODEL_KEY",supports_websockets=false}`;
    await runToEnd(codexBinary(), ["exec", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox", "-c", `model="${MODEL}"`, "-c", 'model_provider="fake"', "-c", provider, "TURN-2: carry on."], {
      cwd, env: { ...process.env, FAKE_MODEL_KEY: "fake-test-key" },
    });
  },
});
