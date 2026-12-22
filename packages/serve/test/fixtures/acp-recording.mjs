// The ACP package (@parcha/agentrun-harness-acp) as a test hands it to serve's loader (acp-package.ts) in its place: every
// export the package's own but two, each adapter factory recording the debug option and the output limit it is called with
// before it makes the real adapter, so a test reads what reached the adapter each entry builds. The records are in one array on
// globalThis (RECORDS), shared with the test that registered this module. Imported by its path, so the test's hook,
// which hands this module in place of the package's name, never hands it to itself.
// The four: Goose's, Cursor's, agy's and Muse's pins (GOOSE_PIN, CURSOR_PIN, AGY_PIN, MUSE_PIN), each with no release until
// the test pins a stand-in it installed (archives[platform]), so their built-in entries are built where no real release
// is. Serve's checks of an install are its own and run unchanged: the stand-in's sha256 (Goose's, agy's, Muse's) or tree
// digest (Cursor's) against the pin.
import * as acp from "../../../run-adapters-acp/dist/index.js";

export * from "../../../run-adapters-acp/dist/index.js";

/** Where the records are kept: `{ factory, model, debug, maxOutputTokens, headers }` per call, in order. */
export const RECORDS = Symbol.for("agentrun.test.acp-adapter-calls");
const records = () => (globalThis[RECORDS] ??= []);
const recorded = (factory) => (options) => {
  records().push({ factory, model: options?.model, debug: options?.debug, maxOutputTokens: options?.maxOutputTokens, headers: options?.provider?.headers });
  return acp[factory](options);
};

/** Goose's, Cursor's, agy's and Muse's pins as the package's, with no release: a test adds its stand-in's at
 *  archives[platform]. */
export const GOOSE_PIN = { ...acp.GOOSE_PIN, archives: {} };
export const CURSOR_PIN = { ...acp.CURSOR_PIN, archives: {} };
export const AGY_PIN = { ...acp.AGY_PIN, archives: {} };
export const MUSE_PIN = { ...acp.MUSE_PIN, archives: {} };
/** Grok Build's, with no release: a test adds its stand-in's at releases[platform]. Its adapter holds its binary to the
 *  package's own pin, which no stand-in meets, so its factory records the call and makes an adapter that only passes its check. */
export const GROK_PIN = { ...acp.GROK_PIN, releases: {} };

export const acpAdapter = recorded("acpAdapter");
export const gooseAdapter = recorded("gooseAdapter");
export const cursorAdapter = recorded("cursorAdapter");
export const agyAdapter = recorded("agyAdapter");
export const museAdapter = recorded("museAdapter");
export const grokAdapter = (options) => (records().push({ factory: "grokAdapter", model: options?.model, debug: options?.debug, maxOutputTokens: options?.maxOutputTokens, contextWindow: options?.contextWindow, headers: options?.provider?.headers }), { check: () => [] });
