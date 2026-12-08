// For gemini-openrouter-route.test.mjs: the routes Codex, pi and Claude Code get for OpenRouter models on this build,
// printed as JSON (functions named, credentials read). With PROBE_OPENROUTER_GEMINI_ONLY=1, wires.ts's TRANSLATED is loaded
// with its openrouter entry as it was before OpenRouter's models went onto Messages and Responses (Gemini's API alone; a
// load hook on the built module), so the two runs differ in that entry alone.
import { registerHooks } from "node:module";

if (process.env.PROBE_OPENROUTER_GEMINI_ONLY === "1") {
  registerHooks({
    load(url, context, next) {
      const loaded = next(url, context);
      if (!url.endsWith("/dist/wires.js")) return loaded;
      const source = String(loaded.source);
      const stripped = source.replace(/openrouter: Object\.freeze\(\["anthropic-messages", "openai-responses", "gemini-generate"\]\)/, 'openrouter: Object.freeze(["gemini-generate"])');
      if (stripped === source) throw new Error("the probe found no openrouter entry on Messages and Responses in TRANSLATED to cut back");
      return { ...loaded, source: stripped };
    },
  });
}

const { TRANSLATED } = await import("../../dist/wires.js");
const { modelOn, providerFor } = await import("../../dist/provider.js");
const { routeOf } = await import("../../dist/runner/model-route.js");

/** `value` as plain data: each function named, each credential read, nothing else changed. */
async function plain(value) {
  if (typeof value === "function") return "[function]";
  if (Array.isArray(value)) return Promise.all(value.map(plain));
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, inner] of Object.entries(value)) {
      out[key] = await plain(inner);
      if (key === "credential" && typeof inner === "function") out.credentialValue = await Promise.resolve(inner()).catch((e) => `throws: ${e.message}`);
    }
    return out;
  }
  return value;
}
const of = async (make) => {
  try {
    return await plain(await make());
  } catch (error) {
    return { throws: `${error.constructor?.name}: ${error.message}` };
  }
};

const env = { OPENROUTER_API_KEY: "fake-test-key" };
const gpt = { provider: "openrouter", modelId: "openai/gpt-6.2-sol" };
const sonnet = { provider: "openrouter", modelId: "anthropic/claude-sonnet-5.5" };
const gemini = { provider: "openrouter", modelId: "google/gemini-4-neon" };
const routes = {};
for (const [name, wire, model, who] of [
  ["codex gpt", "openai-responses", gpt, "codex"],
  ["codex sonnet", "openai-responses", sonnet, "codex"],
  ["codex gemini", "openai-responses", gemini, "codex"],
  ["claude sonnet", "anthropic-messages", sonnet, "claude-agent"],
  ["claude gpt", "anthropic-messages", gpt, "claude-agent"],
  ["claude gemini", "anthropic-messages", gemini, "claude-agent"],
]) {
  routes[`providerFor ${name}`] = await of(() => providerFor(wire, env, model, who));
  routes[`modelOn ${name}`] = await of(() => modelOn(wire, env, `${model.provider}/${model.modelId}`, who));
}
routes["modelOn codex default"] = await of(() => modelOn("openai-responses", env, undefined, "codex"));
routes["modelOn claude default"] = await of(() => modelOn("anthropic-messages", env, undefined, "claude-agent"));
for (const model of [gpt, sonnet, gemini]) {
  routes[`pi routeOf ${model.modelId}`] = await of(() => routeOf(`${model.provider}/${model.modelId}`, env));
  routes[`pi routeOf ${model.modelId} on responses`] = await of(() => routeOf(`${model.provider}/${model.modelId}`, env, "default", ["openai-responses"]));
}
process.stdout.write(JSON.stringify({ translated: TRANSLATED, routes }));
