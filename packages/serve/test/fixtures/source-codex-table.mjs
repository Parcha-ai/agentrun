// The real pinned Codex adapter, with a scripted provider and the ordinary skill validation contract.
import { fauxEntries } from './faux-table.mjs';
import { codexAdapter } from '@parcha/agentrun-harness-codex';
export const STATE = Symbol.for('agentrun.test.source-codex');
export function entries(builtins) {
  const faux = fauxEntries(new URL('./faux-harness.mjs', import.meta.url))(builtins);
  return { ...faux, codex: { ...faux.codex, skillCheck: builtins.codex.skillCheck, adapter: async (_env, needs) => {
    const state = globalThis[STATE]; state.skills = needs.skills ?? []; state.opened = true;
    return codexAdapter({ model: 'gpt-6-luna', provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' },
      sessionsDir: state.sessionsDir, fetch: state.fetch, price: () => 0, ...(needs.skills?.length ? { skills: needs.skills } : {}) });
  } } };
}
