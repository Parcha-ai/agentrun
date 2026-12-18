import { buildWrappedSharePayload, type WrappedShareChoices, type WrappedSourceStatus, type WrappedSummary } from "@parcha/agentrun-wrapped";
import { adaptWrappedSummaryToStoryCards, type WrappedCardRenderOptions, type WrappedStoryCardId } from "@parcha/agentrun-wrapped/wall";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, Chip, Dialog, Segmented, Switch } from "@/components/ui";
import type { Wrapped } from "@/lib/v2";
import { UNWRAPPED_COPY as copy, wrappedRoleBasisFact, wrappedShiftBasisFact, wrappedToolName } from "@/lib/wrappedCopy";
import {
  canvasShareFile,
  createWrappedCardPlayer,
  downloadCanvasPng,
  type WrappedCardPlayer,
  type WrappedCardPlayerFactory,
} from "@/lib/wrappedCardPlayer";
import { wrappedCampaignLink, wrappedVariant } from "@/lib/wrappedShare";

const label = "caps text-label text-muted-foreground";
const CARD_FORMAT = "portrait" as const;
const STORY_CARD_IDS: readonly WrappedStoryCardId[] = ["01", "02", "09", "05", "07"];

type CardItem = { kind: "card"; id: WrappedStoryCardId; options: WrappedCardRenderOptions<WrappedStoryCardId> };
type ToolkitEntry = { harness: string; value: number | null; unit: string };
type StoryItem = CardItem | { kind: "toolkit"; id: "toolkit"; entries: ToolkitEntry[] } | { kind: "compiling"; id: "compiling" } | { kind: "share"; id: "share" };

const day = (value: string) => new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" }).format(new Date(`${value}T00:00:00Z`));
const instantDay = (value: string, timezone: string) => new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeZone: timezone }).format(new Date(value));
const observedRange = (window: { first_day: string; last_day: string } | null) => window ? `${day(window.first_day)} to ${day(window.last_day)}` : copy.noObservedDates;

const statusWords: Record<WrappedSourceStatus, string> = {
  read: copy.sourceRead,
  partial: copy.sourcePartial,
  timed_out: copy.sourceTimedOut,
  unavailable: copy.sourceUnavailable,
  not_found: copy.sourceNotFound,
};
const statusTone = (status: WrappedSourceStatus) => status === "read" ? "success" : status === "partial" || status === "timed_out" || status === "unavailable" ? "warning" : "muted";

function Coverage({ data }: { data: Wrapped }) {
  return (
    <ul className="grid gap-2" aria-label={copy.sources}>
      {data.summary.coverage.sources.map((source) => (
        <li key={source.source} className="grid min-w-0 gap-1 border border-border bg-background/70 p-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
          <p className="break-words font-mono text-body font-semibold">{wrappedToolName(source, "source") ?? copy.unidentifiedSource}</p>
          <Chip tone={statusTone(source.status)}>{statusWords[source.status]}</Chip>
          <p className="break-words font-sans text-small text-muted-foreground sm:col-span-2">{copy.observed} {observedRange(source.observed_window)}</p>
        </li>
      ))}
    </ul>
  );
}

function MissingSources({ data }: { data: Wrapped }) {
  const missing = data.summary.coverage.sources.filter((source) => source.status !== "read");
  if (!missing.length) return null;
  return <p className="absolute inset-x-4 top-14 z-raised mx-auto max-w-3xl border border-warning/50 bg-warning/10 p-3 font-sans text-small text-warning-text sm:inset-x-8" role="status">{copy.missingSources(missing.map((source) => wrappedToolName(source, "source") ?? copy.unidentifiedSource))}</p>;
}

function readiness(data: Wrapped, id: WrappedStoryCardId): WrappedCardRenderOptions<WrappedStoryCardId> | null {
  const summary = data.summary as WrappedSummary;
  const packageCard = adaptWrappedSummaryToStoryCards(summary)[id];
  if (packageCard.status === "ready") return packageCard.options;
  if (id === "01") return summary.cards.year.eligible ? { cardId: "01", format: CARD_FORMAT, data: { year: summary.year } } : null;
  if (id === "09") {
    const count = summary.metrics.active_days.value;
    const activeDays = data.days.filter((entry) => entry.requests > 0).map((entry) => entry.day);
    return summary.cards.year.eligible && count !== null && activeDays.length === count
      ? { cardId: "09", format: CARD_FORMAT, data: { year: summary.year, activeDays } }
      : null;
  }
  if (id === "05") {
    const hourlyHeatmap = data.hours;
    const peakHour = hourlyHeatmap.reduce((best, value, index) => value > (hourlyHeatmap[best] ?? 0) ? index : best, 0);
    return summary.cards.year.eligible && summary.metrics.requests.value !== null && summary.metrics.requests.value > 0 && hourlyHeatmap.length === 24 && hourlyHeatmap.some((value) => value > 0)
      ? { cardId: "05", format: CARD_FORMAT, data: { peakHour, hourlyHeatmap } }
      : null;
  }
  return null;
}

function storyItems(data: Wrapped): StoryItem[] {
  const summary = data.summary as WrappedSummary;
  const items: StoryItem[] = [];
  for (const id of STORY_CARD_IDS) {
    const options = readiness(data, id);
    if (options) items.push({ kind: "card", id, options });
    if (id === "05" && summary.cards.toolkit.eligible) {
      const entries = summary.metrics.harness_mix
        .filter((entry) => entry.harness === "unknown" || entry.value === null || entry.value > 0)
        .sort((a, b) => {
          if (a.harness === "unknown") return 1;
          if (b.harness === "unknown") return -1;
          return (b.value ?? -1) - (a.value ?? -1);
        })
        .map((entry) => ({ harness: entry.harness, value: entry.harness === "unknown" ? null : entry.value, unit: entry.unit }));
      if (entries.length) {
        items.push({ kind: "toolkit", id: "toolkit", entries });
        items.push({ kind: "compiling", id: "compiling" });
      }
    }
  }
  if (summary.cards.share.eligible) items.push({ kind: "share", id: "share" });
  return items;
}

function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    const query = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)");
    if (!query) return;
    const update = () => setReduced(query.matches);
    update();
    query.addEventListener?.("change", update);
    return () => query.removeEventListener?.("change", update);
  }, []);
  return reduced;
}

function StartBriefing({ data, onStart, onSetup, onClose }: { data: Wrapped; onStart: () => void; onSetup: () => void; onClose: () => void }) {
  const empty = !data.summary.cards.year.eligible;
  const cutoff = new Date(data.summary.cutoff);
  const cutoffYear = Number(new Intl.DateTimeFormat("en-US", { year: "numeric", timeZone: data.summary.timezone }).format(cutoff));
  const inclusiveEnd = cutoffYear > data.summary.year ? new Date(cutoff.getTime() - 1) : cutoff;
  return (
    <div role="dialog" aria-modal="true" aria-label={copy.startTitle} className="fixed inset-0 z-dialog flex min-h-0 flex-col overflow-y-auto bg-overlay text-foreground">
      <div className="mx-auto flex min-h-full w-full max-w-3xl flex-col px-5 py-5 md:px-8 md:py-8">
        <div className="flex justify-end"><Button variant="ghost" size="sm" onClick={onClose}>{copy.close}</Button></div>
        <main className="flex flex-1 flex-col justify-center gap-7 py-8">
          <div><p className={label}>{copy.pageTitle}</p><h1 className="mt-3 break-words text-display font-semibold">{copy.startTitle}</h1><p className="mt-4 max-w-prose font-sans text-lead text-muted-foreground">{copy.startScope}</p></div>
          <dl className="grid gap-4 border-y border-border/70 py-5 sm:grid-cols-2"><div><dt className={label}>{cutoffYear > data.summary.year ? copy.coveredThrough : copy.through}</dt><dd className="mt-1 break-words font-mono text-lg font-semibold">{instantDay(inclusiveEnd.toISOString(), data.summary.timezone)}</dd></div><div><dt className={label}>{copy.timezone}</dt><dd className="mt-1 break-words font-mono text-lg font-semibold">{data.summary.timezone}</dd></div></dl>
          <section aria-labelledby="unwrapped-sources-briefing"><h2 id="unwrapped-sources-briefing" className={label}>{copy.sources}</h2><div className="mt-3"><Coverage data={data} /></div></section>
          <section aria-labelledby="unwrapped-privacy-briefing"><h2 className={label}>{copy.privacyTitle}</h2><p id="unwrapped-privacy-briefing" className="mt-2 max-w-prose font-sans text-body text-muted-foreground">{copy.privacyBody}</p></section>
          {empty ? <section className="border-t border-border/70 pt-5" role="status"><h2 className="text-lg font-semibold">{copy.emptyTitle}</h2><p className="mt-2 font-sans text-body text-muted-foreground">{copy.emptyBody}</p><Button className="mt-4" variant="primary" onClick={onSetup}>{copy.setupButton}</Button></section> : <Button className="self-start" size="lg" variant="primary" onClick={onStart}>{copy.startButton}</Button>}
        </main>
      </div>
    </div>
  );
}

export function LoadingBriefing({ year, timezone, sources, onClose }: { year: number; timezone: string; sources: Array<{ source: string; display_name?: string; displayName?: string; name?: string; label?: string; status: string }>; onClose: () => void }) {
  useEffect(() => {
    const close = (event: KeyboardEvent) => { if (event.key === "Escape") { event.preventDefault(); onClose(); } };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [onClose]);
  return <div role="dialog" aria-modal="true" aria-label={copy.startTitle} className="fixed inset-0 z-dialog flex min-h-0 flex-col overflow-y-auto bg-overlay text-foreground"><div className="mx-auto flex min-h-full w-full max-w-3xl flex-col px-5 py-5 md:px-8 md:py-8"><div className="flex justify-end"><Button variant="ghost" size="sm" onClick={onClose}>{copy.close}</Button></div><main className="flex flex-1 flex-col justify-center gap-7 py-8"><div><p className={label}>{copy.pageTitle}</p><h1 className="mt-3 break-words text-display font-semibold">{copy.startTitle}</h1><p className="mt-4 max-w-prose font-sans text-lead text-muted-foreground">{copy.waitingForSources}</p></div><dl className="grid gap-4 border-y border-border/70 py-5 sm:grid-cols-2"><div><dt className={label}>{copy.through}</dt><dd className="mt-1 font-mono text-lg font-semibold">{year}</dd></div><div><dt className={label}>{copy.timezone}</dt><dd className="mt-1 break-words font-mono text-lg font-semibold">{timezone}</dd></div></dl><section aria-labelledby="unwrapped-reading-sources"><h2 id="unwrapped-reading-sources" className={label}>{copy.sources}</h2>{sources.length ? <ul className="mt-3 grid gap-2">{sources.map((source) => <li key={source.source} className="flex min-w-0 items-center justify-between gap-3 border border-border bg-background/70 p-3"><span className="break-words font-mono text-body font-semibold">{wrappedToolName(source, "source") ?? copy.unidentifiedSource}</span><Chip tone={statusTone(source.status as WrappedSourceStatus)}>{copy.readStatus(source.status)}</Chip></li>)}</ul> : <p className="mt-3 font-sans text-body text-muted-foreground" role="status">{copy.waitingForSources}</p>}</section><p className="max-w-prose font-sans text-body text-muted-foreground">{copy.privacyBody}</p></main></div></div>;
}

function CardText({ item, data }: { item: CardItem; data: Wrapped }) {
  const options = item.options;
  if (item.id === "01") return <p className="sr-only">{copy.cardCoverText(data.summary.year)}</p>;
  if (item.id === "02") return <p className="sr-only">{copy.cardPromptsText((options.data as { prompts: number }).prompts)}</p>;
  if (item.id === "09") return <p className="sr-only">{copy.cardDaysText((options.data as { activeDays: readonly string[] }).activeDays.length)}</p>;
  if (item.id === "05") return <p className="sr-only">{copy.cardPeakText((options.data as { peakHour: number }).peakHour)}</p>;
  if (item.id === "07") {
    const persona = options.data as { personaName: string; personaTagline: string };
    return <p className="sr-only">{copy.cardPersonaText(persona.personaName, persona.personaTagline)}</p>;
  }
  return <p className="sr-only">{copy.storyCardAlt(item.id)}</p>;
}

function CanvasCard({ options, cardKey, playerFactory, reducedMotion, visible, onPlayer, onCanvas, onError }: { options: WrappedCardRenderOptions; cardKey: string; playerFactory: WrappedCardPlayerFactory; reducedMotion: boolean; visible: boolean; onPlayer: (key: string, player: WrappedCardPlayer | null) => void; onCanvas?: (canvas: HTMLCanvasElement | null) => void; onError?: () => void }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.width = 1080;
    canvas.height = options.format === "square" ? 1080 : 1920;
    onCanvas?.(canvas);
    const player = playerFactory(canvas, options, { reducedMotion });
    onPlayer(cardKey, player);
    void player.ready.catch(() => onError?.());
    return () => { player.destroy(); onPlayer(cardKey, null); onCanvas?.(null); };
  }, [cardKey, onCanvas, onError, onPlayer, options, playerFactory, reducedMotion]);
  return <canvas ref={canvasRef} role="img" aria-label={copy.storyCardAlt(String(options.cardId))} aria-hidden={!visible} className={`absolute inset-0 h-full w-full object-contain ${visible ? "opacity-100" : "opacity-0"}`} />;
}

function CanvasStage({ item, data, playerFactory, reducedMotion, paused, onError, onCanvas }: { item: CardItem | { kind: "share"; id: "share"; options: WrappedCardRenderOptions<"share">; key: string }; data: Wrapped; playerFactory: WrappedCardPlayerFactory; reducedMotion: boolean; paused: boolean; onError?: () => void; onCanvas?: (canvas: HTMLCanvasElement | null) => void }) {
  const options = item.options;
  const cardKey = "key" in item ? item.key : item.id;
  const [slots, setSlots] = useState<{ current: { key: string; options: WrappedCardRenderOptions }; outgoing: { key: string; options: WrappedCardRenderOptions } | null }>({ current: { key: cardKey, options }, outgoing: null });
  const [players, setPlayers] = useState<Record<string, WrappedCardPlayer>>({});
  const entered = useRef(new Set<string>());
  const transition = useRef<string | null>(null);
  useEffect(() => { setSlots((value) => value.current.key === cardKey ? value : { current: { key: cardKey, options }, outgoing: value.current }); }, [cardKey, options]);
  const onPlayer = useCallback((key: string, player: WrappedCardPlayer | null) => setPlayers((value) => { const next = { ...value }; if (player) next[key] = player; else delete next[key]; return next; }), []);
  useEffect(() => {
    const current = players[slots.current.key];
    if (!current) return;
    const outgoing = slots.outgoing ? players[slots.outgoing.key] : undefined;
    const transitionKey = `${slots.outgoing?.key ?? ""}->${slots.current.key}`;
    if (transition.current === transitionKey) return;
    transition.current = transitionKey;
    if (outgoing) void Promise.all([outgoing.exit(), current.enter()]).finally(() => setSlots((value) => value.outgoing?.key === slots.outgoing?.key ? { ...value, outgoing: null } : value));
    else if (!entered.current.has(slots.current.key)) { entered.current.add(slots.current.key); void current.enter(); }
  }, [players, slots]);
  useEffect(() => { Object.values(players).forEach((player) => paused ? player.pause() : player.resume()); }, [paused, players]);
  return <div className="relative h-full w-full overflow-hidden bg-overlay"><CanvasCard options={slots.current.options} cardKey={slots.current.key} playerFactory={playerFactory} reducedMotion={reducedMotion} visible onPlayer={onPlayer} onCanvas={onCanvas} onError={onError} />{slots.outgoing && <CanvasCard options={slots.outgoing.options} cardKey={slots.outgoing.key} playerFactory={playerFactory} reducedMotion={reducedMotion} visible={false} onPlayer={onPlayer} onError={onError} />}<CardText item={{ kind: "card", id: options.cardId as WrappedStoryCardId, options: options as WrappedCardRenderOptions<WrappedStoryCardId> }} data={data} /></div>;
}

function StoryCanvasBeat({ item, data, playerFactory, reducedMotion, paused }: { item: CardItem; data: Wrapped; playerFactory: WrappedCardPlayerFactory; reducedMotion: boolean; paused: boolean }) {
  const title = item.id === "07" ? copy.styleTitle : copy.yearTitle;
  return <div className="relative h-full w-full"><p className="pointer-events-none absolute inset-x-7 top-14 z-raised font-sans text-small text-muted-foreground sm:inset-x-12">{title}</p><CanvasStage item={item} data={data} playerFactory={playerFactory} reducedMotion={reducedMotion} paused={paused} /></div>;
}

function ToolkitBeat({ entries }: { entries: ToolkitEntry[] }) {
  return <div className="flex h-full w-full flex-col justify-end bg-overlay p-7 pb-16 sm:p-12 sm:pb-20"><p className={label}>{copy.fieldKitBeat}</p><ol className="mt-8 grid gap-5">{entries.map((entry) => <li key={entry.harness} className="grid min-w-0 gap-1 border-b border-border/70 pb-4 last:border-0"><span className="break-words font-sans text-2xl font-semibold sm:text-display">{entry.harness === "unknown" ? copy.notRecorded : wrappedToolName(entry, "harness") ?? copy.unidentifiedToolkit}</span><span className="break-words font-mono text-display font-semibold tabular-nums text-primary">{entry.value === null ? copy.fieldKitUnknown : entry.value.toLocaleString("en-US")}</span><span className="font-mono text-label text-muted-foreground">{entry.value === null ? "" : entry.unit}</span></li>)}</ol></div>;
}

function CompilingBeat() {
  return <div className="flex h-full w-full items-center justify-center bg-overlay p-8 text-center"><p className="font-mono text-xl text-muted-foreground sm:text-display">{copy.compiling}</p></div>;
}

function BasisSheet({ data, open, onClose }: { data: Wrapped; open: boolean; onClose: () => void }) {
  const style = data.summary.work_style;
  return <Dialog open={open} onClose={onClose} title={copy.sourceMethods} description={copy.sourceMethodsDescription} size="md"><dl className="grid gap-4"><div><dt className="font-sans text-small text-muted-foreground">{copy.shiftBasis}</dt><dd className="mt-1 break-words font-mono text-body">{wrappedShiftBasisFact(style)}</dd></div><div><dt className="font-sans text-small text-muted-foreground">{copy.roleBasis}</dt><dd className="mt-1 break-words font-mono text-body">{wrappedRoleBasisFact(style)}</dd></div><div><dt className="font-sans text-small text-muted-foreground">{copy.observedWindow}</dt><dd className="mt-1 break-words font-mono text-body">{observedRange(style.window)}</dd></div></dl><div className="mt-6"><h3 className={label}>{copy.sources}</h3><div className="mt-3"><Coverage data={data} /></div></div></Dialog>;
}

function ShareBeat({ data, playerFactory, reducedMotion, paused, onError }: { data: Wrapped; playerFactory: WrappedCardPlayerFactory; reducedMotion: boolean; paused: boolean; onError?: () => void }) {
  const [variant] = useState(() => wrappedVariant());
  const [layout, setLayout] = useState<"portrait" | "square">("portrait");
  const [choices, setChoices] = useState<Omit<WrappedShareChoices, "variant">>({});
  const [canvas, setCanvas] = useState<HTMLCanvasElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const payload = useMemo(() => buildWrappedSharePayload(data.summary as WrappedSummary, { variant, ...choices }), [choices, data.summary, variant]);
  if (!payload) return <div className="flex h-full items-center justify-center p-8 text-center font-sans text-body text-muted-foreground">{copy.cardRenderFailed}</div>;
  const options = { cardId: "share" as const, format: layout, data: payload };
  const fileName = `agentrun-unwrapped-${payload.year}-${layout}.png`;
  const shareSupported = Boolean(canvas && typeof navigator.share === "function" && (typeof navigator.canShare !== "function" || navigator.canShare({ files: [new File([], fileName, { type: "image/png" })] })));
  const flip = (key: keyof typeof choices) => (on: boolean) => setChoices((value) => ({ ...value, [key]: on }));
  const share = async () => {
    if (!canvas || !shareSupported) return;
    setBusy(true); setMessage(null);
    try { await navigator.share({ files: [await canvasShareFile(canvas, fileName)], text: wrappedCampaignLink(variant) }); }
    catch (error) { if (!(error instanceof DOMException && error.name === "AbortError")) setMessage(copy.shareCancelled); }
    finally { setBusy(false); }
  };
  return <div className="relative flex h-full w-full flex-col items-center justify-center bg-overlay px-4 pb-24 pt-12 sm:px-8"><div className="absolute inset-x-4 top-11 z-raised text-center sm:inset-x-8"><p className={label}>{copy.shareTitle}</p><p className="mt-1 font-sans text-small text-muted-foreground">{copy.shareIntro}</p></div><div className="relative min-h-0 w-full max-w-[min(100%,calc((100dvh-13rem)*9/16))] flex-1"><CanvasStage item={{ kind: "share", id: "share", options, key: `${layout}-${JSON.stringify(choices)}` }} data={data} playerFactory={playerFactory} reducedMotion={reducedMotion} paused={paused} onCanvas={setCanvas} onError={onError} /><div className="sr-only">{copy.cardAlt}</div></div><div className="absolute inset-x-4 bottom-4 z-raised grid gap-3 border border-border/70 bg-overlay/95 p-3 sm:inset-x-8 sm:grid-cols-[auto_1fr_auto] sm:items-end"><Segmented name="unwrapped-card-format" label={copy.formatLabel} value={layout} onChange={setLayout} options={[{ value: "portrait", label: copy.portrait }, { value: "square", label: copy.square }]} /><fieldset className="grid gap-1 sm:grid-cols-3 sm:gap-x-4"><legend className={`${label} sr-only`}>{copy.optionalStats}</legend>{([["include_active_days", copy.includeActiveDays], ["include_sessions", copy.includeSessions], ["include_harness_mix", copy.includeHarnessMix]] as const).map(([key, words]) => <div key={key} className="flex items-center justify-between gap-2"><span id={`unwrapped-${key}`} className="font-sans text-small">{words} <span className="text-muted-foreground">{choices[key] === true ? copy.included : copy.redacted}</span></span><Switch labelledBy={`unwrapped-${key}`} checked={choices[key] === true} onChange={flip(key)} /></div>)}</fieldset><div className="flex justify-end gap-2"><Button disabled={!canvas} onClick={() => canvas && void downloadCanvasPng(canvas, fileName)}>{copy.download}</Button>{shareSupported && <Button variant="primary" disabled={busy} aria-busy={busy} onClick={() => void share()}>{busy ? copy.sharing : copy.share}</Button>}</div>{!shareSupported && <p className="font-sans text-small text-muted-foreground sm:col-span-3" role="status">{copy.shareUnavailable}</p>}{message && <p className="font-sans text-small text-destructive-text sm:col-span-3" role="status">{message}</p>}</div></div>;
}

function StoryChrome({ data, items, index, progress, paused, onClose, onSkip, onBasis }: { data: Wrapped; items: StoryItem[]; index: number; progress: number; paused: boolean; onClose: () => void; onSkip: () => void; onBasis: () => void }) {
  return <><div className="absolute inset-x-4 top-4 z-sticky flex gap-1 sm:inset-x-8" aria-label={copy.storyProgress}>{items.map((item, itemIndex) => <div key={`${item.id}-${itemIndex}`} className="h-1 min-w-0 flex-1 bg-foreground/20"><div className="h-full bg-primary" style={{ width: `${itemIndex < index ? 100 : itemIndex === index ? progress * 100 : 0}%` }} /></div>)}</div><div className="absolute inset-x-4 top-8 z-sticky flex items-center justify-between gap-3 sm:inset-x-8"><Button variant="ghost" size="sm" onClick={onClose}>{copy.close}</Button>{paused && <p className="font-mono text-label text-muted-foreground" role="status">{copy.paused}</p>}</div><MissingSources data={data} /><div className="absolute inset-x-4 bottom-4 z-sticky flex items-center justify-between gap-2 sm:inset-x-8"><Button variant="ghost" size="sm" onClick={onBasis}>{copy.sourceMethods}</Button>{items.some((item, itemIndex) => item.kind === "share" && itemIndex > index) && <Button variant="ghost" size="sm" onClick={onSkip}>{copy.skip}</Button>}</div></>;
}

export function WrappedStory({ data, onClose, onSetup, playerFactory = createWrappedCardPlayer }: { data: Wrapped; onClose: () => void; onSetup: () => void; playerFactory?: WrappedCardPlayerFactory }) {
  const items = useMemo(() => storyItems(data), [data]);
  const [started, setStarted] = useState(false);
  const [index, setIndex] = useState(0);
  const [paused, setPaused] = useState(false);
  const [progress, setProgress] = useState(0);
  const [basisOpen, setBasisOpen] = useState(false);
  const reducedMotion = useReducedMotion();
  const stageRef = useRef<HTMLDivElement>(null);
  const progressRef = useRef(0);
  const holdStarted = useRef(0);
  const suppressTap = useRef(false);
  const item = items[index];
  const shareIndex = items.findIndex((entry) => entry.kind === "share");
  const move = useCallback((next: number) => { if (!items.length) return; setIndex(Math.max(0, Math.min(items.length - 1, next))); setProgress(0); progressRef.current = 0; setPaused(false); }, [items.length]);
  const skip = useCallback(() => { if (shareIndex >= 0) move(shareIndex); }, [move, shareIndex]);
  useEffect(() => { if (started) stageRef.current?.focus(); }, [started]);
  useEffect(() => {
    if (!started) return;
    const duration = item?.kind === "compiling" ? 1500 : 6500;
    if (reducedMotion || paused || !item || item.kind === "share") return;
    const began = Date.now() - progressRef.current * duration;
    const tick = window.setInterval(() => { const value = Math.min(1, (Date.now() - began) / duration); progressRef.current = value; setProgress(value); }, 100);
    const timeout = window.setTimeout(() => move(index + 1), Math.max(0, duration * (1 - progressRef.current)));
    return () => { window.clearInterval(tick); window.clearTimeout(timeout); };
  }, [index, item, move, paused, reducedMotion, started]);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); onClose(); }
      else if (started && event.key === "ArrowLeft") { event.preventDefault(); move(index - 1); }
      else if (started && event.key === "ArrowRight") { event.preventDefault(); move(index + 1); }
      else if (started && event.key === " ") { event.preventDefault(); setPaused((value) => !value); }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [index, move, onClose, started]);
  if (!started) return <StartBriefing data={data} onStart={() => { setStarted(true); setPaused(false); }} onSetup={onSetup} onClose={onClose} />;
  if (!item) return <StartBriefing data={data} onStart={() => setStarted(true)} onSetup={onSetup} onClose={onClose} />;
  const next = () => { if (!suppressTap.current) move(index + 1); suppressTap.current = false; };
  const previous = () => { if (!suppressTap.current) move(index - 1); suppressTap.current = false; };
  const pointerDown = () => { holdStarted.current = Date.now(); setPaused(true); };
  const pointerUp = () => { if (Date.now() - holdStarted.current > 300) suppressTap.current = true; setPaused(false); };
  return <div ref={stageRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label={copy.pageTitle} className="fixed inset-0 z-dialog flex min-h-0 flex-col overflow-hidden bg-overlay text-foreground outline-none" onPointerDown={pointerDown} onPointerUp={pointerUp} onPointerCancel={pointerUp}>
    <StoryChrome data={data} items={items} index={index} progress={progress} paused={paused} onClose={onClose} onSkip={skip} onBasis={() => { setPaused(true); setBasisOpen(true); }} />
    <main className="relative flex min-h-0 flex-1 items-center justify-center px-0 pb-10 pt-12 sm:px-8 sm:pb-12">
      <button type="button" aria-label={copy.previousCard} className="absolute inset-y-16 left-0 z-raised w-1/3 bg-transparent focus-visible:outline focus-visible:outline-focus" onClick={previous} />
      <button type="button" aria-label={copy.nextCard} className="absolute inset-y-16 right-0 z-raised w-2/3 bg-transparent focus-visible:outline focus-visible:outline-focus" onClick={next} />
      <div className="relative h-auto w-full max-w-full sm:h-full sm:w-auto" style={{ aspectRatio: "9 / 16", maxHeight: "calc(100dvh - 7rem)" }}>
        {item.kind === "card" ? <StoryCanvasBeat item={item} data={data} playerFactory={playerFactory} reducedMotion={reducedMotion} paused={paused} />
          : item.kind === "toolkit" ? <ToolkitBeat entries={item.entries} />
            : item.kind === "compiling" ? <CompilingBeat />
              : <ShareBeat data={data} playerFactory={playerFactory} reducedMotion={reducedMotion} paused={paused} />}
      </div>
    </main>
    <BasisSheet data={data} open={basisOpen} onClose={() => setBasisOpen(false)} />
  </div>;
}
