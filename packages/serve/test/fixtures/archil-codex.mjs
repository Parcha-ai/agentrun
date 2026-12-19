// Regional placement checks claim a real Codex pane without downloading the CLI or sending a model request.
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { agent, withEnv } from "../support.mjs";

export function regionalAgent(t) {
  withEnv(t, {
    AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1",
    AGENT_MODEL_API_KEY: randomUUID(),
    AGENT_MODEL: "gpt-5.4-mini",
    AGENT_MODEL_GATEWAY_IDS: "bare",
  }, ["AGENT_MODEL_CODEX", "AGENT_MODEL_PI"]);
  return agent("notes", {
    instructions: "Check placement. [fake: 0 requests together]",
    computer: { kind: "sandbox", provider: "archil" },
  });
}

export const paneCodex = {
  binary: fileURLToPath(new URL("./fake-codex-app-server.mjs", import.meta.url)),
  boxBinary: "/fake/codex",
  jail: fileURLToPath(new URL("./fake-pane-jail.mjs", import.meta.url)),
};
