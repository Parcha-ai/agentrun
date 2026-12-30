// The run folder's inputs/ and outputs/, in a module of its own that imports nothing: the uploads (uploads.ts) and the
// tool gate (tool-gate.ts) both name the first, and the gate can't import uploads.ts without closing an import cycle.

/** Where a run finds its files: `work/inputs/<path>`, each file's `path` with its folders. */
export const INPUTS_DIR = "inputs";

/** Where the agent of a run on a machine's own disk puts what the run is to keep (runner/machine-files.ts): in the folder
 *  of the run's own files there, and by the same path in the run's folder on this server. */
export const OUTPUTS_DIR = "outputs";
