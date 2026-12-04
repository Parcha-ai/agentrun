// The resolve hook readme-preload.mjs registers: `@parcha/agentrun-web` is this package's build, and every other
// `@parcha/` package resolves from this package, as an installed caller's would.
const BUILD = new URL("../../dist/index.js", import.meta.url).href;
const HERE = import.meta.url;

export async function resolve(specifier, context, next) {
  if (specifier === "@parcha/agentrun-web") return { url: BUILD, shortCircuit: true };
  if (specifier.startsWith("@parcha/")) return next(specifier, { ...context, parentURL: HERE });
  return next(specifier, context);
}
