import { RUNNER_STALE_MS, type Store } from "../store/index.js";

export function startLedgerRerecord(store: Pick<Store, "rerecordReopened">) {
  // The reopened runs' ledger rows, recorded again at the store's open (run-patch.ts backfillLedger), are marked done only
  // by a pass that started with no runner of an earlier build there and no run held by a claim taken before the store's
  // open and RUNNER_STALE_MS (an earlier runner whose name a rolling restart took): one such runner ends its runs until
  // its floor read stops it, under the split before. Until a pass marks it, the pass runs again every RUNNER_STALE_MS (the age at which
  // such a runner's row reads as gone), so a run it ended meanwhile is recorded under this build's split with no restart;
  // then the timer stops. A pass that fails is said on stderr and tried at the next tick.
  let rerecordPass: Promise<void> = Promise.resolve();
  let rerecordStopped = store.rerecordReopened === undefined;
  const rerecordTimer = setInterval(() => {
    rerecordPass = rerecordPass.then(async () => {
      if (rerecordStopped) return;
      if (!(await store.rerecordReopened!())) return;
      rerecordStopped = true;
      clearInterval(rerecordTimer);
    }).catch((error: Error) => void process.stderr.write(`agentrun-serve: the ledger rows of the runs a follow-up opened again could not be recorded again (tried again in ${RUNNER_STALE_MS / 1000} s): ${error.message}\n`));
  }, RUNNER_STALE_MS);
  rerecordTimer.unref();
  if (rerecordStopped) clearInterval(rerecordTimer);
  const stopRerecord = async () => {
    rerecordStopped = true;
    clearInterval(rerecordTimer);
    await rerecordPass;
  };
  return stopRerecord;
}
