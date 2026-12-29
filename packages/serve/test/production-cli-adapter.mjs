import { createServer } from "node:http";
import { CODEX_STANDIN_ENV, OPENCODE_STANDIN_ENV, claudeOf, codexOf, opencodeOf } from "../dist/adapters.js";
import { cliSessionIO } from "../dist/runner/cli-run-spec.js";
import { stranger } from "./fixtures/stranger.mjs";

const reached = new Map();
const hit = (id) => reached.set(id, (reached.get(id) ?? 0) + 1);
export const productionConstructorHits = () => Object.fromEntries(reached);
export const resetProductionConstructorHits = () => reached.clear();

/** Expose a scripted fetch through the same HTTP boundary the production provider uses. Only the harness's requests reach
 *  it: a stranger's (fixtures/stranger.mjs: this box probes every new loopback listener with a bare `GET /`) is answered
 *  404 and never handed to `send`, whose script counts each request it is handed as one of the model's steps. */
export async function gatewayFor(send) {
  const server = createServer(async (request, response) => {
    if (stranger(request, response)) return;
    try {
      let body = "";
      for await (const chunk of request) body += chunk;
      const answer = await send(`http://${request.headers.host}${request.url}`, {
        method: request.method,
        headers: request.headers,
        ...(body ? { body } : {}),
      });
      response.writeHead(answer.status, Object.fromEntries(answer.headers));
      if (answer.body) for await (const chunk of answer.body) response.write(Buffer.from(chunk));
      response.end();
    } catch (error) {
      response.writeHead(500, { "content-type": "text/plain" });
      response.end(error instanceof Error ? error.message : String(error));
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    origin: `http://127.0.0.1:${server.address().port}/v1`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const catalogFor = (price, model) => {
  const whole = price?.(model, {}) ?? 0;
  return { getModel: () => ({ cost: { input: whole * 10_000, output: 0 } }) };
};

/** Build a conformance subject through the same production constructor and process-path assignment a claim uses. */
export async function productionCliHarness(id, options) {
  const { model, sessionsDir, fetch, price, needs: more = {} } = options;
  const gateway = fetch ? await gatewayFor(fetch) : undefined;
  const gatewayEnv = gateway
    ? id === "claude-agent"
      ? { ANTHROPIC_API_KEY: `not-a-secret-${"conformance"}`, ANTHROPIC_BASE_URL: gateway.origin }
      : { AGENT_MODEL_BASE_URL: gateway.origin, AGENT_MODEL_API_KEY: `not-a-secret-${"conformance"}` }
    : {};
  const env = {
    AGENTRUN_SERVE_DATA: sessionsDir,
    ...gatewayEnv,
    ...options.env,
  };
  const modelRef = id === "claude-agent" ? { provider: "anthropic", modelId: model } : { provider: "agent-model", modelId: model };
  const needs = { model: modelRef, models: catalogFor(price, model), ...more };
  let adapter;
  try {
    if (id === "claude-agent") {
      const real = await import("@parcha/agentrun-harness-claude");
      const load = async () => (hit(id), real);
      adapter = await claudeOf(
        env,
        needs,
        async () => ({ ...(await load()), verifyClaudeAgentCliAsync: async () => undefined, claudeAgentAdapter: (given) => real.claudeAgentAdapter({ ...given, standIn: { command: process.execPath } }) }),
        async (version) => ({ sdk: options.sdk, sdkVersion: version, cliPath: process.execPath, mcp: { server: await import("@modelcontextprotocol/sdk/server/mcp.js"), types: await import("@modelcontextprotocol/sdk/types.js") } }),
      );
    } else if (id === "codex") {
      env[CODEX_STANDIN_ENV] = JSON.stringify(options.standIn);
      adapter = await codexOf(env, needs, async () => (hit(id), import("@parcha/agentrun-harness-codex")));
    } else if (id === "opencode") {
      env[OPENCODE_STANDIN_ENV] = JSON.stringify(options.standIn);
      adapter = await opencodeOf(env, needs, async () => (hit(id), import("../dist/harness-opencode/index.js")), false);
    } else {
      throw new Error(`no production CLI constructor for ${id}`);
    }
  } catch (error) {
    await gateway?.close();
    throw error;
  }
  return {
    record: "loop",
    close: gateway?.close ?? (async () => undefined),
    adapter: {
      ...adapter,
      open: (spec, io) => adapter.open(spec, cliSessionIO(io, sessionsDir, sessionsDir)),
    },
  };
}
