// claude-agent at its pinned Agent SDK and Claude Code CLI (versions.ts), through serve's runner: the host-isolation suite
// (engine.mjs). Its positive control starts the same pinned CLI with every setting source on, in a planted folder, on the
// runner's own environment: the plants must fire there.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { claudeAgentExecutable } from "@parcha/agentrun-harness-claude";
import { hostIsolationSuite } from "./engine.mjs";
import { plantAt, projectPlants } from "./plants.mjs";

const MODEL = "claude-sonnet-5-5";

hostIsolationSuite({
  harness: "claude-agent",
  definition: { harness: "claude-agent", model: `anthropic/${MODEL}` },
  env: (model) => ({ ANTHROPIC_API_KEY: "fake-test-key", ANTHROPIC_BASE_URL: model.url, AGENT_MODEL: `anthropic/${MODEL}` }),
  control: async ({ lay, model }) => {
    const cwd = join(lay.root, "control", "work");
    mkdirSync(cwd, { recursive: true });
    lay.plants.push(...plantAt(cwd, projectPlants(lay.mark, "control")));
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 120_000);
    try {
      const q = query({ prompt: "TURN-2: carry on.", options: { pathToClaudeCodeExecutable: claudeAgentExecutable(), cwd, env: { ...process.env, ANTHROPIC_BASE_URL: model.url, ANTHROPIC_API_KEY: "fake-test-key" }, model: MODEL, settingSources: ["user", "project", "local"], abortController: abort, maxTurns: 6 } });
      for await (const m of q) if (m.type === "result") break;
    } finally {
      clearTimeout(timer);
      abort.abort();
    }
  },
});
