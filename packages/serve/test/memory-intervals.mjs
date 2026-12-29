// The store's computer intervals in memory (store.computerIntervals), as the store writes them: opened once per provider
// and id (a second is ignored), kept, ended only while no end is written; `fail` makes every write throw (a store that
// is down). Its rows are read back by run, in the order they were made. The time a claim held and its ledger refused is
// kept owed by computer and stretch (`owed`), as the store's computer_owed keeps it.
export function memoryIntervals({ fail = false } = {}) {
  const rows = new Map();
  const owed = new Map();
  const key = (provider, providerId) => `${provider}\u0000${providerId}`;
  const refuse = () => {
    if (fail) throw new Error("the store is down");
  };
  return {
    rows,
    async opened(row) {
      refuse();
      if (!rows.has(key(row.provider, row.providerId))) rows.set(key(row.provider, row.providerId), { ...row, kept: false, endedAt: null, bookedMs: 0, connectedAt: null });
    },
    async connected(provider, providerId, at) {
      refuse();
      const row = rows.get(key(provider, providerId));
      if (row && row.connectedAt === null) row.connectedAt = at;
    },
    async booked(provider, providerId, ms) {
      refuse();
      const row = rows.get(key(provider, providerId));
      if (row && Number.isSafeInteger(ms) && ms > 0) row.bookedMs += ms;
    },
    async kept(provider, providerId) {
      refuse();
      const row = rows.get(key(provider, providerId));
      if (row) row.kept = true;
    },
    async ended(provider, providerId, at) {
      refuse();
      const row = rows.get(key(provider, providerId));
      if (row && row.endedAt === null) row.endedAt = at;
    },
    async forRun(runId) {
      return [...rows.values()].filter((row) => row.runId === runId).sort((a, b) => a.startedAt - b.startedAt).map((row) => ({ ...row }));
    },
    owed,
    async owe(provider, providerId, from, to, priced) {
      refuse();
      const row = rows.get(key(provider, providerId));
      const at = `${key(provider, providerId)}\u0000${from}`;
      if (!row || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || to <= from) return false;
      if (!owed.has(at)) owed.set(at, { provider, providerId, from, to, priced: priced.map((one) => ({ ...one })) });
      return true;
    },
    async owedForRun(runId) {
      return [...owed.values()]
        .map((one) => ({ one, row: rows.get(key(one.provider, one.providerId)) }))
        .filter(({ row }) => row?.runId === runId)
        .sort((a, b) => (a.one.providerId < b.one.providerId ? -1 : a.one.providerId > b.one.providerId ? 1 : a.one.from - b.one.from))
        .map(({ one }) => ({ runId, ...one }));
    },
    async paidOwed(provider, providerId, from) {
      refuse();
      const at = `${key(provider, providerId)}\u0000${from}`;
      const one = owed.get(at);
      if (!one) return false;
      owed.delete(at);
      const row = rows.get(key(provider, providerId));
      if (row) row.bookedMs += one.to - one.from;
      return true;
    },
  };
}
