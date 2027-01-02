import type { Settings } from "../store/store.js";

/** A cleanup may wait while another run writes its row. Recheck after each batch, even when
 *  processed rows stay in the store. Each cleanup phase starts with its own set. */
export async function* runsWithSettings(settings: Settings, agentId: string, ...prefixes: [string, string?]) {
  const seen = new Set<string>();
  for (;;) {
    const before = seen.size;
    for (const id of await settings.runIdsWithSetting(agentId, ...prefixes)) {
      if (seen.has(id)) continue;
      seen.add(id);
      yield id;
    }
    if (seen.size === before) return;
  }
}
