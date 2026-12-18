import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { client, serve, withEnv } from "./support.mjs";

export const workspace = "lab:one";
export const board = { workspace, computer: "cmp-aaaaaaaaaaaaaaaa", profile: "board.v1" };
export const second = { ...board, computer: "cmp-bbbbbbbbbbbbbbbb" };
export const sensor = { workspace, computer: "cmp-cccccccccccccccc", profile: "thermometer.v1" };
export const other = { ...sensor, workspace: "lab:two", computer: "cmp-dddddddddddddddd" };
export const grants = [board, sensor, second, other];
export const base = "/embedded-device";
export const thermometer = {
  protocol: "0.3", version: "0.3.0", os: "esp-idf", kind: "embedded", arch: "xtensa",
  groups: ["events"], device: { maker: "Lab", model: "Thermometer" },
  features: { "events.temperature_f": true },
};
export const k151 = {
  ...thermometer, groups: ["wasm"], device: { maker: "M5Stack", model: "StackChan K151" },
  features: { "wasm.named": true, "wasm.mic_event": true },
};

export async function lab(t, options = {}, records = grants) {
  withEnv(t, { AGENTRUN_EMBEDDED_GRANTS: JSON.stringify(records) }, ["AGENTRUN_EMBEDDED_GRANT"]);
  const token = randomBytes(32).toString("hex");
  const server = await serve(t, { apiOnly: true, runner: false, tokens: [{ id: "backend", token }], workspaceTokens: ["backend"], ...options });
  const api = client(server.baseUrl, token);
  const driver = client(server.baseUrl);
  const owner = (method, path, body, headers) => api(method, path, body, { "agentrun-workspace": workspace, authorization: "Bearer " + token, ...headers });
  const issue = ({ computer, workspace }) => owner("POST", base + "/pairings", { provider: computer }, { "agentrun-workspace": workspace });
  const pair = (code, hello) => driver("POST", base + "/pair", { code, name: "Fixture", hello });
  const status = ({ computer, workspace }) => owner("GET", base + "?provider=" + computer, undefined, { "agentrun-workspace": workspace });
  const revoke = ({ computer, workspace }) => owner("DELETE", base + "/" + computer, undefined, { "agentrun-workspace": workspace });
  async function enroll(grant) {
    const issued = await issue(grant);
    assert.equal(issued.status, 201);
    const result = await pair(issued.body.code, grant.profile === "thermometer.v1" ? thermometer : k151);
    assert.equal(result.status, 201);
    assert.equal(result.body.computer, grant.computer);
    return result.body.token;
  }
  return { server, owner, driver, issue, pair, status, revoke, enroll };
}
