// opencode at its pinned OpenCode (harness-opencode binary.ts), through serve's runner and its model gateway: the
// host-isolation suite (engine.mjs). Its positive control starts the same pinned binary as a person would
// (`opencode run`), in a planted folder, on the runner's own HOME and environment: the plants must fire there (OpenCode
// loads its plugins at start, whatever the model answers).
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { openCodeBinary } from "../../dist/harness-opencode/binary.js";
import { hostIsolationSuite, runToEnd } from "./engine.mjs";
import { plantAt, projectPlants } from "./plants.mjs";

const MODEL = "gpt-test";

hostIsolationSuite({
  harness: "opencode",
  definition: { harness: "opencode" },
  env: (model) => ({ AGENT_MODEL_BASE_URL: model.url, AGENT_MODEL: MODEL, AGENT_MODEL_API_KEY: "fake-test-key", AGENT_MODEL_PRICE: "1,2,0.5" }),
  control: async ({ lay, model }) => {
    const cwd = join(lay.root, "control", "work");
    mkdirSync(cwd, { recursive: true });
    lay.plants.push(...plantAt(cwd, projectPlants(lay.mark, "control")));
    const config = { provider: { fake: { npm: "@ai-sdk/openai-compatible", options: { baseURL: `${model.url}/v1`, apiKey: "fake-test-key" }, models: { [MODEL]: {} } } }, model: `fake/${MODEL}` };
    await runToEnd(openCodeBinary(), ["run", "TURN-2: carry on."], { cwd, env: { ...process.env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) }, ms: 90_000 });
  },
});
