// Simulate a ready store and runner without giving the server a test switch.
// Only the server's readiness input changes. Use the real feature negotiation.
import { registerHooks } from "node:module";
import { runFeatures as negotiate } from "../dist/start-switches.js";
export * from "../dist/start-switches.js";

let ready = false;
export function liveUsageReady(t) {
  ready = true;
  t.after(() => { ready = false; });
}

export function runFeatures(enabled, available) {
  return negotiate(enabled, ready ? { ...available, live_usage_v1: true } : available);
}

export async function heldSupport() {
  const server = new URL("../dist/server.js", import.meta.url).href;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === server && specifier === "./start-switches.js") {
        return { shortCircuit: true, url: import.meta.url };
      }
      return next(specifier, context);
    },
  });
  try { return await import("./support.mjs"); }
  finally { hooks.deregister(); }
}
