// The longest value a run's tool key may have (run-keys.ts runKeysOf). A module of its own, importing nothing, so the
// store's light read (store/journal/light-record.ts) sizes what it keeps from it without the run-keys module's imports.

/** The longest key value taken. */
export const MAX_KEY = 8192;
