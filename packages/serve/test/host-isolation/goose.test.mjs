// goose at its pinned Goose release (run-adapters-acp pinned-binary.ts GOOSE_PIN), over ACP through serve's runner, its
// model Anthropic's wire on the fake: the host-isolation suite (engine.mjs). The binary is the one AGENTRUN_TEST_GOOSE
// names (CI downloads the pinned release and checks its digest; serve checks it against the pin again), installed as
// `agentrun harness install goose` puts it. Its positive control starts the same binary as a person would
// (`goose run`), in a planted folder, on the runner's own HOME and environment: the plants must fire there.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { installGoose, needsGoose } from "../fixtures/goose-installed.mjs";
import { hostIsolationSuite, runToEnd } from "./engine.mjs";
import { plantAt, projectPlants } from "./plants.mjs";

const MODEL = "claude-sonnet-5-5";

hostIsolationSuite({
  harness: "goose",
  skip: needsGoose,
  definition: { harness: "goose", model: `anthropic/${MODEL}` },
  env: (model) => ({ ANTHROPIC_API_KEY: "fake-test-key", ANTHROPIC_BASE_URL: model.url, AGENT_MODEL: `anthropic/${MODEL}` }),
  prepare: ({ lay }) => installGoose(lay.data),
  control: async ({ lay, model }) => {
    const cwd = join(lay.root, "control", "work");
    mkdirSync(cwd, { recursive: true });
    lay.plants.push(...plantAt(cwd, projectPlants(lay.mark, "control")));
    await runToEnd(process.env.AGENTRUN_TEST_GOOSE, ["run", "--with-builtin", "developer", "-t", "TURN-2: carry on."], {
      cwd, env: { ...process.env, GOOSE_PROVIDER: "anthropic", GOOSE_MODEL: MODEL, ANTHROPIC_HOST: model.url, ANTHROPIC_API_KEY: "fake-test-key", GOOSE_DISABLE_KEYRING: "1" }, ms: 90_000,
    });
  },
});
