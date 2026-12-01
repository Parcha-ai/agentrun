// pi, serve's native harness, in the runner's own process at its pinned pi packages (serve's package.json), its model
// through serve's gateway: the host-isolation suite (engine.mjs). Its positive control is the same pinned pi as a person
// runs it (its CLI, `pi --print`, every source on) in a planted folder on the runner's HOME, its model the same fake
// (a provider in the agent folder's models.json): the plants must fire there (an extension is imported into the loading
// process, and the planted AGENTS.md is sent to the model).
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { hostIsolationSuite, runToEnd } from "./engine.mjs";
import { plantAt, projectPlants } from "./plants.mjs";

const PI_CLI = join(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "bundle", "cli.js");
/** The variable pi reads the control's model key from (its models.json names a variable, not a key). */
const KEY_NAME = "FAKE_MODEL_KEY";

hostIsolationSuite({
  harness: "pi",
  definition: { harness: "pi" },
  env: (model) => ({ AGENT_MODEL_BASE_URL: `${model.url}/v1`, AGENT_MODEL: "gpt-test", AGENT_MODEL_API_KEY: "fake-test-key", AGENT_MODEL_PRICE: "1,2,0.5" }),
  control: async ({ lay, model }) => {
    const cwd = join(lay.root, "control", "work");
    mkdirSync(cwd, { recursive: true });
    lay.plants.push(...plantAt(cwd, projectPlants(lay.mark, "control")));
    const agentDir = join(lay.home, ".pi", "agent");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: `${model.url}/v1`, api: "openai-completions", apiKey: KEY_NAME, models: [{ id: "gpt-test" }] } } }));
    await runToEnd(process.execPath, [PI_CLI, "--print", "--provider", "fake", "--model", "gpt-test", "TURN-2: carry on."], {
      cwd, env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, [KEY_NAME]: "fake-test-key" }, ms: 90_000,
    });
  },
});
