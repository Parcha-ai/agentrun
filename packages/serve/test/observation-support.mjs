import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { serve } from "./support.mjs";

export const source = {
  source_id: "selected-claude",
  harness: "claude",
  mode: "harness",
  external_session_id: null,
  include_future_sessions: true,
};
export const sourceCodex = {
  ...source,
  source_id: "selected-codex",
  harness: "codex",
};
export const registration = (mode = "otlp") => ({
  workspace_id: "local",
  installation_id: randomUUID(),
  operation_id: randomUUID(),
  display_name: "Backend worker",
  cli_version: "0.1.10",
  adapters: [
    { harness: "claude", adapter_version: "1", activity: "lifecycle" },
    { harness: "codex", adapter_version: "1", activity: "lifecycle" },
  ],
  selections: [source, sourceCodex],
  ingestion_mode: mode,
});

export function controlClient(s) {
  const origin = s.baseUrl.replace(/\/v2$/, "");
  return async (
    method,
    path,
    body,
    credential = s.token,
    headers = {},
  ) => {
    const response = await fetch(origin + "/api/v2/control" + path, {
      method,
      headers: {
        Authorization: "Bearer " + credential,
        "content-type": "application/json",
        ...headers,
      },
      ...(body === undefined
        ? {}
        : { body: Buffer.isBuffer(body) ? body : JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  };
}
export async function setup(t, mode = "otlp") {
  const s = await serve(t, { runner: false });
  const request = controlClient(s);
  const requestBody = registration(mode),
    reply = await request("POST", "/connectors", requestBody);
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  const { connector, credential } = reply.body;
  const scoped = (operation, body, headers = {}) =>
    request(
      "POST",
      `/connectors/${connector.id}/${operation}`,
      body,
      credential,
      headers,
    );
  const send = (body, revision = "1") =>
    scoped("otel/v1/logs", body, {
      "X-AgentRun-Selections-Revision": revision,
    });
  const view = async () => {
    const r = await s.api("GET", "/observations");
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body;
  };
  return {
    ...s,
    request,
    requestBody,
    connector,
    credential,
    scoped,
    send,
    view,
  };
}

export const pollingEvent = (sequence, usage, extra = {}) => ({
  event_id: randomUUID(),
  source_id: sourceCodex.source_id,
  external_session_id: "opaque-codex-session",
  sequence,
  type: "session_observed",
  occurred_at: new Date().toISOString(),
  metadata: { harness: "codex", activity: "working" },
  ...(usage === undefined ? {} : { usage }),
  ...extra,
});
