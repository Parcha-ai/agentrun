import { type ReactNode, useEffect, useRef, useState } from "react";
import { capWords, pausedWords } from "@/components/NeedsYou";
import { RaceLane } from "@/components/Race";
import { Scorecard } from "@/components/Scorecard";
import { StatusBadge } from "@/components/StatusBadge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Picker } from "@/components/ui/picker";
import { Spinner } from "@/components/ui/spinner";
import type { Client } from "@/lib/client";
import { problemOf } from "@/lib/client";
import { runEnded } from "@/lib/format";
import { uuid } from "@/lib/idempotency";
import { firstRevision, type LaneChoice } from "@/lib/race";
import { blinded, deepJudgeStart, type JudgeHarness, judgePick, judgesOf, laneRecord, modelsOf, quickJudgeStart, unblind } from "@/lib/raceJudges";
import { fromDecisions, fromEvaluation } from "@/lib/scorecard";
import { uploadFile } from "@/lib/uploads";
import type { Run } from "@/lib/v2";

type Api = Client;

/** A race's judges, under its lanes. The quick judge (Jev, raceJudges.ts) starts on its own once every lane has ended and
 *  shows its scorecard; the deep judge runs when asked, on the harness and model picked here, live like a lane, and
 *  shows its scorecard when it ends. `onStarted` reads the race again, so a judge just started joins the page. */
export function RaceJudges({ v2, label, lanes, judges, harnesses, now, onStarted, upload = uploadFile }: {
  v2: Api; label: string; lanes: Run[]; judges: Run[]; harnesses: JudgeHarness[]; now: number; onStarted: () => void;
  upload?: (file: File) => Promise<{ file_id: string }>;
}) {
  const { quick: listed, deep } = judgesOf(judges);
  const quick = useRunRead(v2, listed);
  const ended = lanes.length >= 2 && lanes.every((r) => runEnded(r.status));
  const name = (judge: Run) => {
    const map = unblind(judge, lanes);
    return (id: string) => {
      const lane = map.get(id);
      if (!lane) return id;
      const who = [lane.labels?.harness, lane.labels?.model].filter(Boolean).join(" · ") || lane.run_id;
      return <a className="font-mono text-small hover:underline" href={`#/runs/${encodeURIComponent(lane.run_id)}`}>{who}</a>;
    };
  };

  // The quick judge: once, when every lane has ended and none was started. Its agent and its run's key are the race's
  // own, so a second page open on the race (or this one read again) finds the run the first started.
  const [quickError, setQuickError] = useState<string | null>(null);
  const asked = useRef(false);
  const startQuick = async () => {
    asked.current = true;
    setQuickError(null);
    try {
      const sent = quickJudgeStart(label, await inFull(v2, lanes));
      const revision = await firstRevision(v2, sent.agent);
      await v2.startRun(sent.agent.id, { ...sent.run, revision }, `race-${label}-quick-judge`);
      onStarted();
    } catch (e) {
      setQuickError(problemOf(e));
    }
  };
  useEffect(() => {
    if (ended && !quick && !asked.current) void startQuick();
  }, [ended, quick]); // eslint-disable-line react-hooks/exhaustive-deps

  // The deep judge: on request. Each lane's record is read and sent as a file, then the judge's agent and run made.
  const [choice, setChoice] = useState<LaneChoice | null>(() => judgePick(harnesses));
  useEffect(() => { if (!choice) setChoice(judgePick(harnesses)); }, [harnesses]); // eslint-disable-line react-hooks/exhaustive-deps
  const [deepState, setDeepState] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null });
  // A judgment asked for and not yet confirmed started: its agent, run and key, kept so the button asked again (after an
  // answer lost on the way back) sends the same start, which the server answers with the run it already started, never
  // a second paid one. A new harness or model is a new judgment; a confirmed start lets it go.
  const asking = useRef<{ choice: LaneChoice; sent: ReturnType<typeof deepJudgeStart>; key: string } | null>(null);
  const startDeep = async () => {
    if (!choice || deepState.busy) return;
    setDeepState({ busy: true, error: null });
    try {
      const was = asking.current;
      if (!was || was.choice.harness !== choice.harness || was.choice.model !== choice.model) {
        const full = await inFull(v2, lanes);
        const blind = blinded(label, full);
        const files = await Promise.all(blind.map(async (b) => (await upload(laneRecord(await v2.runExport(b.run.run_id), b.id))).file_id));
        const key = uuid();
        asking.current = { choice, key, sent: deepJudgeStart(label, full, choice, files, key.replace(/-/g, "").slice(0, 12)) };
      }
      const { sent, key } = asking.current!;
      const revision = await firstRevision(v2, sent.agent);
      await v2.startRun(sent.agent.id, { ...sent.run, revision }, key);
      asking.current = null;
      setDeepState({ busy: false, error: null });
      onStarted();
    } catch (e) {
      setDeepState({ busy: false, error: problemOf(e) });
    }
  };
  const runnable = harnesses.filter((h) => h.available && modelsOf(h).length);
  const offered = runnable.find((h) => h.id === choice?.harness);

  return (
    <section data-race-judges aria-label="Judges" className="space-y-6 px-5 pb-8 md:px-8">
      <div data-quick-judge className="border bg-card">
        <header className="flex flex-wrap items-center gap-2 border-b px-4 py-3">
          <h2 className="caps text-small font-semibold">Quick judge</h2>
          <span className="text-small text-muted-foreground">Jev scores every final answer, blind, then picks the best.</span>
          {quick && <span className="ml-auto"><StatusBadge run={quick} /></span>}
        </header>
        <div className="p-4">
          {quickError ? (
            <Banner tone="error" actions={<Button size="xs" onClick={() => void startQuick()}>Try again</Button>}>The quick judge did not start: {quickError}</Banner>
          ) : !quick ? (
            <p role="status" className="text-body text-muted-foreground">{ended ? <span className="inline-flex items-center gap-2"><Spinner />Starting the quick judge</span> : "It starts when every lane has ended."}</p>
          ) : <QuickResult run={quick} name={name(quick)} />}
        </div>
      </div>

      <div data-deep-judge className="border bg-card">
        <header className="flex flex-wrap items-center gap-2 border-b px-4 py-3">
          <h2 className="caps text-small font-semibold">Deep judge</h2>
          <span className="text-small text-muted-foreground">An agent reads every lane's whole run, blind, and scores it with evidence.</span>
        </header>
        <div className="flex flex-wrap items-end gap-2 p-4">
          {choice && runnable.length ? (
            <>
              <div data-judge-harness="" data-value={choice.harness} className="w-48">
                <Picker label="Judge harness" value={choice.harness} disabled={deepState.busy} className="w-full"
                  options={runnable.map((h) => ({ value: h.id, label: h.id }))}
                  onChange={(id) => { const h = runnable.find((x) => x.id === id); if (h) setChoice({ harness: h.id, model: h.default_model ?? modelsOf(h)[0] }); }} />
              </div>
              <div data-judge-model="" data-value={choice.model} className="w-72">
                <Picker label="Judge model" value={choice.model} disabled={deepState.busy} className="w-full"
                  options={(offered ? modelsOf(offered) : []).map((m) => ({ value: m, label: m }))}
                  onChange={(model) => setChoice({ ...choice, model })} />
              </div>
              <Button variant="primary" size="md" disabled={!ended || deepState.busy} aria-busy={deepState.busy} onClick={() => void startDeep()}>
                {deepState.busy ? "Sending the lanes" : deep.length ? "Judge again" : "Judge the race"}
              </Button>
              {!ended && <span className="text-small text-muted-foreground">Every lane must end first.</span>}
            </>
          ) : <p className="text-body text-muted-foreground">No harness runs on this server to judge with.</p>}
        </div>
        {deepState.error && <div className="px-4 pb-4"><Banner tone="error">The judge did not start: {deepState.error}</Banner></div>}
        {deep.map((run, i) => <DeepResult key={run.run_id} v2={v2} run={run} now={now} name={name(run)} latest={i === 0} />)}
      </div>
    </section>
  );
}

/** Runs as `getRun` reads them. A list of runs (the race's read) carries neither a run's input nor its result, and a
 *  judge needs both: the task each lane was given and the answer it gave. */
const inFull = async (v2: Pick<Client, "getRun">, runs: readonly Run[]) => {
  const full = await Promise.all(runs.map((r) => v2.getRun(r.run_id)));
  // A lane whose words can't be shown yet is never judged as one that gave no answer.
  if (full.some((r) => r.text_not_ready)) throw new Error("A lane's answer can't be shown yet. Try again in a minute.");
  return full;
};

/** A run read whole, by its id, every second until it ends (Jev answers in seconds, sooner than the race is read again).
 *  A run waiting on a person (input_required: its cap to be raised, say) is not read again until the person comes back
 *  to the page (it takes focus, or is shown again), as they do from raising it on the run's page; then it is read once,
 *  and every second again while it works. A newer list read of the race never replaces it: the list's copy has no result. */
function useRunRead(v2: Pick<Client, "getRun">, given: Run | undefined): Run | undefined {
  const [read, setRead] = useState<Run | null>(null);
  const id = given?.run_id;
  useEffect(() => {
    setRead(null);
    if (!id) return;
    let stopped = false, waiting = false, timer: ReturnType<typeof setTimeout> | undefined;
    const again = async () => {
      waiting = false;
      try {
        const r = await v2.getRun(id);
        if (stopped) return;
        setRead(r);
        if (r.text_not_ready) { timer = setTimeout(() => void again(), Math.max(1000, r.text_not_ready.retry_after_ms)); return; }
        if (runEnded(r.status)) return;
        if (r.status === "input_required") { waiting = true; return; }
      } catch { /* read again */ }
      if (!stopped) timer = setTimeout(() => void again(), 1000);
    };
    const back = () => { if (waiting && !stopped && document.visibilityState !== "hidden") void again(); };
    window.addEventListener("focus", back);
    document.addEventListener("visibilitychange", back);
    void again();
    return () => {
      stopped = true;
      clearTimeout(timer);
      window.removeEventListener("focus", back);
      document.removeEventListener("visibilitychange", back);
    };
  }, [id, v2]);
  return read && read.run_id === id ? read : given;
}

/** The quick judge's result: its scorecard once it completed, where it waits when its cap paused it, or where it is. */
function QuickResult({ run, name }: { run: Run; name: (id: string) => ReactNode }) {
  const link = <a className="underline underline-offset-2" href={`#/runs/${encodeURIComponent(run.run_id)}`}>Open its run</a>;
  if (run.status === "input_required" && run.pending?.kind === "budget") {
    const needs = run.pending.needs_usd;
    return (
      <p data-quick-judge-paused="" className="text-body text-warning-text">
        {pausedWords(run.pending)}{typeof needs === "number" && Number.isFinite(needs) ? `: its next decision needs at least ${capWords(needs)}` : ""}. {link} to raise its cap.
      </p>
    );
  }
  if (runEnded(run.status) && run.text_not_ready) return <p role="status" className="text-body text-muted-foreground">{run.text_not_ready.message} {link}.</p>;
  if (!runEnded(run.status) || (run.status === "completed" && !run.result)) return <p role="status" className="inline-flex items-center gap-2 text-body text-muted-foreground"><Spinner />Jev is judging</p>;
  const card = run.status === "completed" ? fromDecisions(run.result?.output) : null;
  if (!card) return <p className="text-body text-destructive-text">The quick judge ended without a scorecard ({run.status}). {link}.</p>;
  return <Scorecard card={card} name={name} />;
}

/** One deep judge: its run live, as a lane is, and its scorecard once it completed. An older one shows folded. */
function DeepResult({ v2, run: first, now, name, latest }: { v2: Api; run: Run; now: number; name: (id: string) => ReactNode; latest: boolean }) {
  // The lane view reads the run whole and says each read here; the race's list copy it starts from has no result.
  const [run, setRun] = useState(first);
  const card = run.status === "completed" ? fromEvaluation(run.result?.output) : null;
  return (
    <details data-deep-judge-run={run.run_id} open={latest} className="border-t">
      <summary className="flex cursor-pointer items-center gap-2 px-4 py-3 text-body">
        <span className="font-mono text-small">{[run.labels?.harness, run.labels?.model].filter(Boolean).join(" · ")}</span>
        <span className="ml-auto"><StatusBadge run={run} /></span>
      </summary>
      <div className="grid gap-4 p-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <RaceLane v2={v2} first={run} now={now} answer={false} onRun={setRun} />
        <div className="min-w-0">
          {card ? <Scorecard card={card} name={name} />
            : runEnded(run.status) && run.text_not_ready ? <p role="status" className="text-body text-muted-foreground">{run.text_not_ready.message}</p>
            : run.status === "completed" && run.result ? <p className="text-body text-destructive-text">The judge's answer held no scorecard that meets its schema. Its answer is on <a className="underline underline-offset-2" href={`#/runs/${encodeURIComponent(run.run_id)}`}>its run</a>.</p>
            : runEnded(run.status) && run.status !== "completed" ? <p className="text-body text-destructive-text">The judge {run.status}.</p>
            : <p role="status" className="inline-flex items-center gap-2 text-body text-muted-foreground"><Spinner />The judge is reading the lanes. Its scorecard shows here when it ends.</p>}
        </div>
      </div>
    </details>
  );
}
