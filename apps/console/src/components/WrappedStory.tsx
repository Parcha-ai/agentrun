import { buildWrappedSharePayload, type WrappedShareChoices, type WrappedSourceStatus, type WrappedSummary } from "@parcha/agentrun-wrapped";
import type { WrappedStoryCardId } from "@parcha/agentrun-wrapped/wall";
import { useEffect, useMemo, useState } from "react";
import { Button, Chip, Segmented, Switch } from "@/components/ui";
import { compact } from "@/lib/format";
import type { Wrapped } from "@/lib/v2";
import { UNWRAPPED_COPY as copy, wrappedLowDataWords, wrappedRoleBasisFact, wrappedShiftBasisFact, wrappedStyleWords } from "@/lib/wrappedCopy";
import {
  downloadWrappedCard,
  renderLedWrappedCard,
  renderLedWrappedStoryCard,
  wrappedCampaignLink,
  wrappedShareFile,
  wrappedVariant,
  type RenderedWrappedCard,
  type WrappedCardLayout,
  type WrappedCardRenderer,
  type WrappedStoryCardRenderer,
} from "@/lib/wrappedShare";

const panel = "border bg-card p-4";
const label = "caps text-label text-muted-foreground";
const steps = [copy.startTitle, copy.yearTitle, copy.toolkitTitle, copy.styleTitle, copy.shareTitle] as const;

const day = (value: string, _timezone = "UTC") => new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" }).format(new Date(`${value}T00:00:00Z`));
const instantDay = (value: string, timezone: string) => new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeZone: timezone }).format(new Date(value));
const month = (value: string, timezone: string) => new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone: timezone }).format(new Date(`${value}-15T12:00:00Z`));
const statusWords: Record<WrappedSourceStatus, string> = {
  read: copy.sourceRead,
  partial: copy.sourcePartial,
  timed_out: copy.sourceTimedOut,
  unavailable: copy.sourceUnavailable,
  not_found: copy.sourceNotFound,
};
const statusTone = (status: WrappedSourceStatus) => status === "read" ? "success" : status === "partial" ? "warning" : "muted";
const packageDisplayName = (value: object): string | undefined => {
  const named = value as { display_name?: unknown; displayName?: unknown; name?: unknown; label?: unknown };
  return [named.display_name, named.displayName, named.name, named.label].find((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)?.trim();
};

function Coverage({ data }: { data: Wrapped }) {
  return (
    <ul className="mt-3 grid gap-2" aria-label={copy.sources}>
      {data.summary.coverage.sources.map((source, index) => (
        <li key={source.source} className="grid min-w-0 gap-1 border bg-background p-3 md:grid-cols-[minmax(0,1fr)_auto] md:items-center">
          <div className="min-w-0">
            <p className="break-words font-mono text-body font-semibold">{packageDisplayName(source) ?? copy.sourcePending(index + 1)}</p>
          </div>
          <Chip tone={statusTone(source.status)}>{statusWords[source.status]}</Chip>
          <p className="break-words font-sans text-small text-muted-foreground md:col-span-2">
            {copy.observed} {source.observed_window ? copy.observedRange(day(source.observed_window.first_day, data.summary.timezone), day(source.observed_window.last_day, data.summary.timezone)) : copy.noObservedDates}
          </p>
        </li>
      ))}
    </ul>
  );
}

function MonthBars({ data }: { data: Wrapped }) {
  const values = data.summary.metrics.months.map((entry) => entry.qualifying_sessions.value ?? 0);
  const top = Math.max(1, ...values);
  return (
    <div className="mt-4">
      <p className={label}>{copy.monthlyActivity}</p>
      <div className="mt-3 flex h-24 items-end gap-1" aria-hidden="true">
        {values.map((value, index) => <div key={data.summary.metrics.months[index]!.month} className="min-w-0 flex-1 bg-primary" style={{ height: `${value > 0 ? Math.max(4, value / top * 100) : 2}%` }} />)}
      </div>
      <ul className="sr-only" aria-label={copy.monthlyActivity}>
        {data.summary.metrics.months.map((entry) => <li key={entry.month}>{copy.monthlyFigure(month(entry.month, data.summary.timezone), entry.qualifying_sessions.value ?? copy.notRecorded, entry.qualifying_sessions.unit)}</li>)}
      </ul>
      <div className="mt-1 flex gap-1 font-mono text-micro text-muted-foreground" aria-hidden="true">
        {data.summary.metrics.months.map((entry) => <span key={entry.month} className="min-w-0 flex-1 text-center">{entry.month.slice(5)}</span>)}
      </div>
    </div>
  );
}

function StoryCardVisual({ summary, cardId, renderer }: { summary: WrappedSummary; cardId: WrappedStoryCardId; renderer: WrappedStoryCardRenderer }) {
  const [card, setCard] = useState<RenderedWrappedCard | null | undefined>();
  useEffect(() => {
    let current = true;
    setCard(undefined);
    void renderer(summary, cardId).then(
      (rendered) => { if (current) setCard(rendered); },
      () => { if (current) setCard(null); },
    );
    return () => { current = false; };
  }, [cardId, renderer, summary]);
  if (card === null) return null;
  return (
    <figure className={panel} aria-label={copy.storyCardPreview}>
      {card ? <img className="mx-auto h-auto max-h-[60vh] max-w-full border object-contain" src={card.src} alt={copy.storyCardAlt(cardId)} /> : <div className="h-80 bg-muted" role="status" aria-label={copy.cardReading} />}
      <figcaption className="sr-only">{copy.storyCardCaption(cardId)}</figcaption>
    </figure>
  );
}

function MissingSources({ data }: { data: Wrapped }) {
  const missing = data.summary.coverage.sources.filter((source) => source.status === "partial" || source.status === "timed_out" || source.status === "unavailable");
  if (!missing.length) return null;
  return <p className="border border-warning/50 bg-warning/5 p-3 font-sans text-small text-warning-text" role="status">{copy.missingSources(missing.map((source) => packageDisplayName(source) ?? copy.sourcePending(data.summary.coverage.sources.indexOf(source) + 1)))}</p>;
}

function Start({ data, onNext, onSetup, storyCards }: { data: Wrapped; onNext: () => void; onSetup: () => void; storyCards: WrappedStoryCardRenderer }) {
  const empty = !data.summary.cards.year.eligible;
  const cutoff = new Date(data.summary.cutoff);
  const cutoffYear = Number(new Intl.DateTimeFormat("en-US", { year: "numeric", timeZone: data.summary.timezone }).format(cutoff));
  const isPastPeriod = cutoffYear > data.summary.year;
  const inclusiveEnd = isPastPeriod ? new Date(cutoff.getTime() - 1) : cutoff;
  return (
    <div className="grid gap-4">
      <div>
        <h2 className="text-2xl font-semibold">{copy.promise}</h2>
        <p className="mt-2 max-w-prose font-sans text-lead text-muted-foreground">{copy.startScope}</p>
      </div>
      <section className={panel} aria-labelledby="unwrapped-period">
        <h3 id="unwrapped-period" className={label}>{isPastPeriod ? copy.coveredThrough : copy.through}</h3>
        <p className="mt-2 break-words font-mono text-lg font-semibold">{instantDay(inclusiveEnd.toISOString(), data.summary.timezone)}</p>
        <p className="mt-1 break-words font-sans text-body text-muted-foreground">{copy.timezone} {data.summary.timezone}</p>
      </section>
      <section className={panel} aria-labelledby="unwrapped-sources">
        <h3 id="unwrapped-sources" className={label}>{copy.sources}</h3>
        <Coverage data={data} />
      </section>
      <section className={panel} aria-labelledby="unwrapped-privacy">
        <h3 id="unwrapped-privacy" className={label}>{copy.privacyTitle}</h3>
        <p className="mt-2 max-w-prose font-sans text-body text-muted-foreground">{copy.privacyBody}</p>
      </section>
      <StoryCardVisual summary={data.summary as WrappedSummary} cardId="01" renderer={storyCards} />
      {empty ? (
        <section className={panel} role="status">
          <h3 className="text-lg font-semibold">{copy.emptyTitle}</h3>
          <p className="mt-2 max-w-prose font-sans text-body text-muted-foreground">{copy.emptyBody}</p>
          <Button className="mt-4" variant="primary" onClick={onSetup}>{copy.setupButton}</Button>
        </section>
      ) : <Button className="justify-self-start" variant="primary" onClick={onNext}>{copy.startButton}</Button>}
    </div>
  );
}

function Year({ data, storyCards }: { data: Wrapped; storyCards: WrappedStoryCardRenderer }) {
  const summary = data.summary;
  const peak = summary.metrics.peak_month;
  return (
    <div className="grid gap-4">
      <h2 className="text-2xl font-semibold">{copy.yearTitle}</h2>
      <StoryCardVisual summary={summary as WrappedSummary} cardId="02" renderer={storyCards} />
      <div className="grid gap-4 sm:grid-cols-2">
        {[{ label: copy.activeDays, metric: summary.metrics.active_days }, { label: copy.recordedSessions, metric: summary.metrics.qualifying_sessions }].map(({ label: name, metric }) => (
          <section key={name} className={panel}>
            <h3 className={label}>{name}</h3>
            <p className="mt-2 font-mono text-figure font-semibold tabular-nums">{metric.value ?? copy.notRecorded}</p>
            <p className="font-sans text-small text-muted-foreground">{metric.unit}</p>
          </section>
        ))}
      </div>
      <section className={panel}>
        <MonthBars data={data} />
        <p className="mt-4 font-sans text-body text-muted-foreground">
          {peak.month && peak.value !== null ? copy.peakFigure(month(peak.month, summary.timezone), peak.value.toLocaleString("en-US"), peak.unit) : copy.noPeakMonth}
        </p>
      </section>
    </div>
  );
}

function Toolkit({ data, storyCards }: { data: Wrapped; storyCards: WrappedStoryCardRenderer }) {
  const mix = data.summary.metrics.harness_mix;
  const known = mix.filter((entry) => entry.harness !== "unknown" && entry.value !== null && entry.value > 0).sort((a, b) => (b.value ?? 0) - (a.value ?? 0));
  const favorite = known[0];
  return (
    <div className="grid gap-4">
      <div><h2 className="text-2xl font-semibold">{copy.toolkitTitle}</h2><p className="mt-2 font-sans text-body text-muted-foreground">{copy.toolkitIntro}</p></div>
      <StoryCardVisual summary={data.summary as WrappedSummary} cardId="01" renderer={storyCards} />
      {favorite && <section className={panel}><h3 className={label}>{copy.mostRecorded}</h3><p className="mt-2 break-words font-mono text-xl font-semibold">{packageDisplayName(favorite) ?? copy.recordedToolkit(1)}</p><p className="mt-1 font-sans text-small text-muted-foreground">{copy.mostRecordedNote}</p></section>}
      <section className={panel}>
        <ul className="grid gap-3" aria-label={copy.toolkitTitle}>
          {mix.map((entry, index) => (
            <li key={entry.harness} className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] gap-3 border-b pb-3 last:border-0 last:pb-0">
              <span className="break-words font-mono text-body">{entry.harness === "unknown" ? copy.notRecorded : packageDisplayName(entry) ?? copy.recordedToolkit(index + 1)}</span>
              {entry.harness !== "unknown" && <span className="font-mono text-body tabular-nums text-muted-foreground">{entry.value ?? copy.notRecorded} {entry.unit}</span>}
            </li>
          ))}
        </ul>
      </section>
      <div className="grid gap-4 sm:grid-cols-2">
        <section className={panel}><h3 className={label}>{copy.tokensDetail}</h3><p className="mt-2 font-mono text-figure font-semibold">{data.summary.metrics.tokens.value === null ? copy.noPersonalDetail : compact(data.summary.metrics.tokens.value)}</p></section>
      </div>
      <section className={panel}><h3 className={label}>{copy.sources}</h3><Coverage data={data} /></section>
    </div>
  );
}

function Style({ data, storyCards }: { data: Wrapped; storyCards: WrappedStoryCardRenderer }) {
  const style = data.summary.work_style;
  const words = style.shift.id && style.role.id ? wrappedStyleWords(style.shift.id, style.role.id) : null;
  const name = words ? copy.styleName(words.shift, words.role) : wrappedLowDataWords.name;
  const tagline = words?.tagline ?? wrappedLowDataWords.tagline;
  return (
    <div className="grid gap-4">
      <div><p className={label}>{copy.styleTitle}</p><h2 className="mt-2 break-words text-display font-semibold">{name}</h2><p className="mt-3 max-w-prose font-sans text-lead">{tagline[0]} {tagline[1]}</p><p className="mt-3 max-w-prose font-sans text-body text-muted-foreground">{copy.styleSnapshot}</p></div>
      <StoryCardVisual summary={data.summary as WrappedSummary} cardId="07" renderer={storyCards} />
      <section className={panel} aria-labelledby="unwrapped-evidence">
        <h3 id="unwrapped-evidence" className={label}>{copy.evidenceTitle}</h3>
        <dl className="mt-3 grid gap-3">
          <div><dt className="font-sans text-small text-muted-foreground">{copy.shiftBasis}</dt><dd className="mt-1 break-words font-mono text-body">{wrappedShiftBasisFact(style)}</dd></div>
          <div><dt className="font-sans text-small text-muted-foreground">{copy.roleBasis}</dt><dd className="mt-1 break-words font-mono text-body">{wrappedRoleBasisFact(style)}</dd></div>
          <div><dt className="font-sans text-small text-muted-foreground">{copy.observedWindow}</dt><dd className="mt-1 break-words font-mono text-body">{style.window ? copy.observedRange(day(style.window.first_day, data.summary.timezone), day(style.window.last_day, data.summary.timezone)) : copy.noObservedDates}</dd></div>
        </dl>
      </section>
    </div>
  );
}

function Share({ data, renderer }: { data: Wrapped; renderer: WrappedCardRenderer }) {
  const [variant] = useState(() => wrappedVariant());
  const [layout, setLayout] = useState<WrappedCardLayout>("portrait");
  const [choices, setChoices] = useState<Omit<WrappedShareChoices, "variant">>({});
  const [card, setCard] = useState<RenderedWrappedCard | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const payload = useMemo(() => buildWrappedSharePayload(data.summary as WrappedSummary, { variant, ...choices }), [choices, data.summary, variant]);
  useEffect(() => {
    let current = true;
    setCard(null);
    setMessage(null);
    if (payload) void renderer(payload, layout).then(
      (rendered) => { if (current) setCard(rendered); },
      () => { if (current) setMessage(copy.cardRenderFailed); },
    );
    return () => { current = false; };
  }, [layout, payload, renderer]);
  if (!payload) return <Style data={data} storyCards={renderLedWrappedStoryCard} />;
  const fileName = `agentrun-unwrapped-${payload.year}-${layout}.png`;
  const file = card ? wrappedShareFile(card, fileName) : null;
  const shareSupported = Boolean(file && typeof navigator.share === "function" && (typeof navigator.canShare !== "function" || navigator.canShare({ files: [file] })));
  const flip = (key: keyof typeof choices) => (on: boolean) => setChoices((value) => ({ ...value, [key]: on }));
  const share = async () => {
    if (!card || !file || !shareSupported) return;
    setBusy(true);
    setMessage(null);
    try { await navigator.share({ files: [file], text: wrappedCampaignLink(variant) }); }
    catch (error) { if (!(error instanceof DOMException && error.name === "AbortError")) setMessage(copy.shareCancelled); }
    finally { setBusy(false); }
  };
  return (
    <div className="grid gap-4">
      <div><h2 className="text-2xl font-semibold">{copy.shareTitle}</h2><p className="mt-2 font-sans text-body text-muted-foreground">{copy.shareIntro}</p></div>
      <section className={panel}>
        <Segmented name="unwrapped-card-format" label={copy.formatLabel} value={layout} onChange={setLayout} options={[{ value: "portrait", label: copy.portrait }, { value: "square", label: copy.square }]} />
        <fieldset className="mt-4 grid gap-3">
          <legend className={label}>{copy.optionalStats}</legend>
          {([
            ["include_active_days", copy.includeActiveDays],
            ["include_sessions", copy.includeSessions],
            ["include_harness_mix", copy.includeHarnessMix],
          ] as const).map(([key, words]) => <div key={key} className="flex items-center justify-between gap-3"><span id={`unwrapped-${key}`} className="font-sans text-body">{words}</span><Switch labelledBy={`unwrapped-${key}`} checked={choices[key] === true} onChange={flip(key)} /></div>)}
        </fieldset>
      </section>
      <figure className={panel} aria-label={copy.previewLabel}>
        {card ? <img className="mx-auto h-auto max-h-[60vh] max-w-full border object-contain" src={card.src} alt={copy.cardAlt} /> : <div className="h-80 bg-muted" role="status" aria-label={copy.reading} />}
        <figcaption className="sr-only">{copy.shareCaption(copy.styleName(wrappedStyleWords(payload.work_style.shift.id, payload.work_style.role.id).shift, wrappedStyleWords(payload.work_style.shift.id, payload.work_style.role.id).role), payload.stats?.active_days, payload.stats?.qualifying_sessions)}</figcaption>
      </figure>
      <div className="flex flex-wrap justify-end gap-2">
        <Button disabled={!card} onClick={() => card && downloadWrappedCard(card, fileName)}>{copy.download}</Button>
        {shareSupported && <Button variant="primary" disabled={busy || !card} aria-busy={busy} onClick={() => void share()}>{busy ? copy.sharing : copy.share}</Button>}
      </div>
      {!shareSupported && <p className="font-sans text-small text-muted-foreground" role="status">{copy.shareUnavailable}</p>}
      {message && <p className="font-sans text-small text-destructive-text" role="status">{message}</p>}
    </div>
  );
}

export function WrappedStory({ data, go, cards = renderLedWrappedCard, storyCards = renderLedWrappedStoryCard }: { data: Wrapped; go: (hash: string) => void; cards?: WrappedCardRenderer; storyCards?: WrappedStoryCardRenderer }) {
  const [step, setStep] = useState(0);
  const shareEligible = data.summary.cards.share.eligible;
  const lastStep = shareEligible ? steps.length - 1 : steps.length - 2;
  const move = (next: number) => setStep(Math.max(0, Math.min(lastStep, next)));
  return (
    <div className="mx-auto grid w-full max-w-4xl gap-6 p-5 md:p-6">
      <ol className="grid grid-cols-2 gap-1 sm:flex" aria-label={copy.stepLabel}>
        {steps.map((name, index) => <li key={name} className="min-w-0 last:col-span-2 sm:last:col-span-1 sm:flex-1"><Button className="w-full min-w-0 overflow-hidden text-ellipsis" size="sm" title={name} variant={index === step ? "primary" : "outline"} aria-current={index === step ? "step" : undefined} disabled={index > lastStep} onClick={() => move(index)}>{name}</Button></li>)}
      </ol>
      <MissingSources data={data} />
      <section tabIndex={0} aria-label={copy.keyboard} onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === "ArrowLeft") { event.preventDefault(); move(step - 1); }
        if (event.key === "ArrowRight") { event.preventDefault(); move(step + 1); }
      }}>
        {step === 0 ? <Start data={data} onNext={() => move(1)} onSetup={() => go("#/agents/connect")} storyCards={storyCards} />
          : step === 1 ? <Year data={data} storyCards={storyCards} />
            : step === 2 ? <Toolkit data={data} storyCards={storyCards} />
              : step === 3 ? <Style data={data} storyCards={storyCards} />
                : <Share data={data} renderer={cards} />}
      </section>
      {data.summary.cards.year.eligible && <div className="flex flex-wrap justify-between gap-2">
        <Button disabled={step === 0} onClick={() => move(step - 1)}>{copy.previous}</Button>
        <div className="flex flex-wrap justify-end gap-2">
          {shareEligible && step < lastStep && <Button onClick={() => move(lastStep)}>{copy.skip}</Button>}
          {step < lastStep && <Button variant="primary" onClick={() => move(step + 1)}>{copy.next}</Button>}
        </div>
      </div>}
    </div>
  );
}
