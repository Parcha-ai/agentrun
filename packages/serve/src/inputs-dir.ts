// The run folder's inputs/, in a module of its own that imports nothing: the uploads (uploads.ts) and the tool gate
// (tool-gate.ts) both name it, and the gate can't import uploads.ts without closing an import cycle.

/** Where a run finds its files: `work/inputs/<path>`, each file's `path` with its folders. */
export const INPUTS_DIR = "inputs";
