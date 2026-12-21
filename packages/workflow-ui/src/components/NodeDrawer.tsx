import { format, kindLabel, LabelContext, type Labels, type WorkflowLabels, useLabels } from "../labels";
import { stateWord } from "../lib/wfGraph";
import { ChevronRight, ExternalLink, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "../ui/button";
import { Chip } from "../ui/chip";
import { Dialog } from "../ui/dialog";
import { type Answer, type Decision, type Effect, type Evidence, isHeld, itemCounts, itemLabel, itemOutcome, markOf, ms, optionName, type Question, type Rule, type RunGraph, type Selection, stoppedBy, usd, verdictOf } from "../lib/runGraph";
import { cn } from "../lib/cn";
import { kindWithModel } from "../lib/nodeModel";
import { at, nodeMeta } from "../lib/workflowDoc";
import { httpHref } from "../lib/safeUrl";
import { mcpCallTool } from "../lib/mcpTool";
import type { ReadRunFile } from "../client";

const CONTAINERS = new Set(["chain", "parallel", "route", "map", "loop", "workflow"]);
const STATE_TONE: Record<string, "success" | "active" | "error" | "warning" | "muted" | "plain"> = { done: "success", working: "active", held: "warning", failed: "error", review: "warning", escalated: "warning", stopped: "muted", "not-run": "muted", pending: "plain" };
const shownState = (status: string | undefined, held: boolean) => (held && status === "working" ? "held" : status);
export function StateChip({ state }: { state: string | undefined }) {
  const s = markOf(state) ?? "pending";
  return <Chip tone={STATE_TONE[s] ?? "plain"} className="whitespace-nowrap">{stateWord(useLabels(), s)}</Chip>;
}

export function ProviderChip({ provider }: { provider: string | null | undefined }) {
  if (!provider) return null;
  const v = provider === "parallel" ? "--wf-parallel" : provider === "openrouter" ? "--wf-openrouter" : "--wf-jev";
  return <span className="caps inline-flex h-5 items-center border px-1.5 text-micro leading-none" style={{ color: `hsl(var(${v}))`, borderColor: `hsl(var(${v}) / .6)`, background: `hsl(var(${v}) / .12)` }}>{provider}</span>;
}

const TONE_TEXT: Record<string, string> = { good: "text-success-text", warn: "text-warning-text", bad: "text-destructive-text" };
const span = (a?: string | null, b?: string | null) => (a && b ? Date.parse(b) - Date.parse(a) : undefined);

/** The drawer beside the run's graph: what one node, or one map item, did. A decision's verdict card (a bar per answer,
 *  the rule and the action it took), its sources, the images and the state the model saw; a tool call's input and output. */
/** `readFile`: the host's read of a run file, for its images. `shared`: a shared run's view (the share page), which loads
 *  no image: a decision's pages and a document's are named, never drawn, and a provider's URL is never fetched. */
export function NodeDrawer({ labels, ...props }: Parameters<typeof Drawer>[0] & { labels?: WorkflowLabels }) {
  const words = useLabels(labels);
  return <LabelContext.Provider value={words}><Drawer {...props} /></LabelContext.Provider>;
}

function Drawer({ data, selected, onSelect, onClose, readFile, shared = false }: { data: RunGraph; selected: NonNullable<Selection>; onSelect: (s: Selection) => void; onClose: () => void; readFile: ReadRunFile; shared?: boolean }) {
  const words = useLabels();
  const node = data.graph.nodes.find((n) => n.path === selected.path);
  const [zoom, setZoom] = useState<Zoomed | null>(null);
  if (!node) return null;
  const run = data.nodes[node.path];
  const meta = nodeMeta(data.workflow, node.path, node as unknown as Record<string, unknown>);
  const mapPath = node.kind === "map" ? node.path : data.graph.nodes.find((n) => n.kind === "map" && node.path.startsWith(`${n.path}/body/`))?.path;
  const item = selected.item != null && mapPath ? data.nodes[mapPath]?.items?.find((x) => x.index === selected.item) : undefined;
  const decisionsHere = data.decisions.filter((d) => d.node === node.path);
  const effectsHere = data.effects.filter((e) => e.node === node.path);
  const inMap = !!mapPath && node.kind !== "map";
  const time = span(run?.startedAt, run?.endedAt);
  const held = isHeld(data.run);

  return (
    <aside className="flex min-h-0 flex-col bg-background" aria-label={words.details}>
      <header className="border-b px-5 py-4">
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <p className="caps flex items-center gap-1.5 text-label text-muted-foreground">
              {meta.decision ? kindLabel(words, node.kind).toLowerCase() : kindWithModel(kindLabel(words, node.kind).toLowerCase(), run, words)}{meta.tool ? ` · ${toolName(meta.tool, words)}` : node.via ? ` · ${node.via}` : ""}
              {meta.tool && mcpCallTool(meta.tool) && <McpMark />}
              {item && <><ChevronRight className="size-3" aria-hidden /> {words.item.toLowerCase()} {item.index + 1}</>}
            </p>
            <h2 className="mt-1 break-words font-mono text-lg font-semibold leading-tight">{item ? itemLabel(data, mapPath!, item.index) ?? `${words.item} ${item.index + 1}` : node.label}</h2>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <StateChip state={shownState(item ? item.status : run?.status, held)} />
              {item && (() => { const o = itemOutcome(data, mapPath!, item, words); return o.outcome ? <span className="font-mono text-label" title={o.pNote}>{words.outcome} <b className={TONE_TEXT[o.tone ?? ""]}>{o.outcome}</b>{o.p !== undefined && <span className="text-muted-foreground"> · {p2(o.p)}</span>}</span> : null; })()}
              {meta.decision && <ProviderChip provider={meta.provider} />}
              {meta.decision && (run?.model ?? meta.model) && <span className="font-mono text-label text-muted-foreground">{run?.model ?? meta.model}</span>}
              {run?.branch && <span className="font-mono text-label">{words.took} <b>{run.branch}</b></span>}
              {!item && time !== undefined && <span className="font-mono text-label text-muted-foreground">{ms(time)}</span>}
            </div>
          </div>
          <Button size="icon" variant="ghost" aria-label={words.closeDetails} onClick={onClose}><X aria-hidden /></Button>
        </div>
        {item && <button type="button" className="caps mt-3 text-label text-muted-foreground hover:text-foreground" onClick={() => onSelect({ path: mapPath!, item: null })}>{format(words.allItems, { count: data.nodes[mapPath!]?.items?.length ?? 0, name: data.graph.nodes.find((n) => n.path === mapPath)?.label ?? "" })}</button>}
      </header>
      <div className="min-h-0 flex-1 space-y-5 overflow-auto px-5 py-5">
        {item ? <ItemDetail data={data} mapPath={mapPath!} index={item.index} status={shownState(item.status, held)!} readFile={readFile} zoom={setZoom} shared={shared} />
          : node.kind === "map" ? <ItemTable data={data} mapPath={node.path} onSelect={onSelect} held={held} />
          : inMap && (decisionsHere.length || effectsHere.length) ? <PerItem data={data} path={node.path} mapPath={mapPath!} onSelect={onSelect} />
          : <>
              {node.kind === "parallel" && <Jury data={data} path={node.path} onSelect={onSelect} />}
              {decisionsHere.map((d, k) => <VerdictCard key={d.id ?? k} d={d} readFile={readFile} zoom={setZoom} shared={shared} />)}
              {effectsHere.map((e, k) => <ToolCard key={k} e={e} readFile={readFile} zoom={setZoom} shared={shared} sibling={stoppedBy(data, e, words)} />)}
              {!decisionsHere.length && !effectsHere.length && node.kind !== "parallel" && <NoRecord kind={node.kind} status={shownState(run?.status, held)} meta={meta} />}
            </>}
        <Definition workflow={data.workflow} path={node.path} kind={node.kind} />
      </div>
      {zoom && <Zoom shown={zoom} readFile={readFile} onClose={() => setZoom(null)} />}
    </aside>
  );
}

function NoRecord({ kind, status, meta }: { kind: string; status?: string; meta: ReturnType<typeof nodeMeta> }) {
  const words = useLabels();
  const text = meta.decision
    ? status === "working" ? words.asking : status === "held" ? words.heldNotice : words.notAsked
    : kind === "code" ? words.noCodeRecord
    : kind === "route" ? words.noRouteRecord
    : CONTAINERS.has(kind) ? words.inside : words.noRecord;
  return <p className="border border-dashed px-4 py-3 text-body text-muted-foreground">{text}</p>;
}

/** Every item of a map: its document, state, verdict, cost and time. A row opens the item. */
function ItemTable({ data, mapPath, onSelect, held }: { data: RunGraph; mapPath: string; onSelect: (s: Selection) => void; held: boolean }) {
  const words = useLabels();
  const items = data.nodes[mapPath]?.items ?? [];
  const c = itemCounts(items);
  return (
    <section>
      <div className="mb-3 grid grid-cols-5 border">
        {([[words.items, c.total], [words.done, c.done], [held ? words.heldTitle : words.working, c.working], [words.reviewTitle, c.review], [words.failed, c.failed]] as const).map(([l, n]) => (
          <div key={l} className="border-r px-3 py-2 last:border-r-0"><p className="caps text-micro text-muted-foreground">{l}</p><p className="font-mono text-lg font-semibold tabular-nums">{n}</p></div>
        ))}
      </div>
      <table className="w-full border-collapse font-mono text-small">
        <thead><tr className="caps text-left text-micro text-muted-foreground"><th className="border-b py-1.5 pr-2 font-normal">#</th><th className="border-b py-1.5 pr-2 font-normal">{words.item}</th><th className="border-b py-1.5 pr-2 font-normal">{words.statusTitle}</th><th className="border-b py-1.5 pr-2 font-normal">{words.verdict}</th><th className="border-b py-1.5 text-right font-normal">{words.cost}</th></tr></thead>
        <tbody>
          {items.map((it) => {
            const ds = data.decisions.filter((d) => d.item === it.index && !!d.node?.startsWith(`${mapPath}/body`));
            const o = itemOutcome(data, mapPath, it, words);
            const cost = ds.length ? (ds.some((d) => d.cost_usd === null) ? null : ds.reduce((a, d) => a + (d.cost_usd ?? 0), 0)) : undefined;
            return (
              <tr key={it.index} className="cursor-pointer hover:bg-accent" onClick={() => onSelect({ path: mapPath, item: it.index })}>
                <td className="border-b py-1.5 pr-2 tabular-nums text-muted-foreground">{it.index + 1}</td>
                <td className="max-w-[140px] truncate border-b py-1.5 pr-2" title={itemLabel(data, mapPath, it.index)}>{itemLabel(data, mapPath, it.index) ?? "—"}</td>
                <td className="border-b py-1.5 pr-2"><StateChip state={shownState(it.status, held)} /></td>
                <td className="max-w-[150px] truncate whitespace-nowrap border-b py-1.5 pr-2" title={[o.pNote, ...ds.map((d) => verdictOf(d, words))].filter(Boolean).join(", ")}>
                  {o.outcome ? <><span className={cn("font-semibold", TONE_TEXT[o.tone ?? ""])}>{o.outcome}</span>{o.p !== undefined && <span className="ml-2 tabular-nums text-muted-foreground">{p2(o.p)}</span>}</>
                    : ds.map((d) => verdictOf(d, words)).filter(Boolean).join(", ") || <span className="text-muted-foreground">—</span>}
                </td>
                <td className="border-b py-1.5 text-right tabular-nums">{cost === undefined ? <span className="text-muted-foreground">—</span> : cost === null ? words.unknownCost : usd(cost)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}

/** One node inside a map, across its items: each item's verdict or call, a row each. */
function PerItem({ data, path, mapPath, onSelect }: { data: RunGraph; path: string; mapPath: string; onSelect: (s: Selection) => void }) {
  const words = useLabels();
  const ds = data.decisions.filter((d) => d.node === path);
  const es = data.effects.filter((e) => e.node === path);
  const rows = (data.nodes[mapPath]?.items ?? []).map((it) => ({ it, d: ds.find((x) => x.item === it.index), e: es.find((x) => x.item === it.index) })).filter((r) => r.d || r.e);
  const known = ds.filter((d) => d.cost_usd !== null);
  const timed = ds.filter((d) => d.latency_ms !== null);
  const lat = timed.length ? timed.reduce((a, d) => a + (d.latency_ms ?? 0), 0) / timed.length : undefined;
  return (
    <section>
      {ds.length > 0 && (
        <p className="mb-3 font-mono text-small text-muted-foreground">{ds.length} {words.asked} · {usd(known.reduce((a, d) => a + (d.cost_usd ?? 0), 0))}{known.length < ds.length ? ` + ${ds.length - known.length} ${words.unknown}` : ""} · {words.mean} {ms(lat)}</p>
      )}
      <table className="w-full border-collapse font-mono text-small">
        <tbody>
          {rows.map(({ it, d, e }) => (
            <tr key={it.index} className="cursor-pointer hover:bg-accent" onClick={() => onSelect({ path: mapPath, item: it.index })}>
              <td className="border-b py-1.5 pr-2 tabular-nums text-muted-foreground">{it.index + 1}</td>
              <td className="max-w-[150px] truncate border-b py-1.5 pr-2">{itemLabel(data, mapPath, it.index)}</td>
              <td className="border-b py-1.5 pr-2">{d ? verdictOf(d, words) : e ? <StateChip state={e.status} /> : null}</td>
              <td className="border-b py-1.5 text-right tabular-nums text-muted-foreground">{d ? ms(d.latency_ms) : e ? ms(span(e.startedAt, e.endedAt)) : ""}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

/** A parallel node whose branches each answered the same yes/no question: the jurors side by side, their mean and
 *  spread. Nothing for a parallel of other work. */
function Jury({ data, path, onSelect }: { data: RunGraph; path: string; onSelect: (s: Selection) => void }) {
  const words = useLabels();
  const prefix = `${path}/branches/`;
  const ds = data.decisions.filter((d) => d.node?.startsWith(prefix) && /^\d+$/.test(d.node.slice(prefix.length)) && d.item === null);
  const ids = new Set(ds.flatMap((d) => Object.keys(d.answers ?? {})));
  const [q] = [...ids];
  const votes = ds.map((d) => ({ d, a: d.answers?.[q] })).filter((v): v is { d: Decision; a: Extract<Answer, { type: "noul" }> } => v.a?.type === "noul");
  if (ids.size !== 1 || votes.length < 2) return <NoRecord kind="parallel" meta={{ decision: false }} />;
  const ps = votes.map((v) => v.a.noul);
  const mean = ps.reduce((a, b) => a + b, 0) / ps.length;
  const spread = Math.max(...ps) - Math.min(...ps);
  const label = (d: Decision) => data.graph.nodes.find((n) => n.path === d.node)?.label ?? d.node;
  return (
    <section className="border bg-card">
      <header className="border-b px-4 py-2.5">
        <p className="caps text-micro text-muted-foreground">{format(words.jury, { count: votes.length })} · {q}</p>
        <p className="mt-1 text-body leading-snug">{(ds[0].questions?.[q] as { instructions?: string } | undefined)?.instructions ?? q}</p>
      </header>
      <ul className="divide-y">
        {votes.map(({ d, a }) => (
          <li key={d.id ?? d.executionPath}>
            <button type="button" className="flex w-full items-center gap-3 px-4 py-2 text-left font-mono text-small hover:bg-accent" onClick={() => onSelect({ path: d.node!, item: null })}>
              <span className="w-[92px] shrink-0"><ProviderChip provider={d.provider} /></span>
              <span className="w-[132px] shrink-0 truncate" title={d.model ?? ""}>{d.model ?? label(d)}</span>
              <Bar p={a.noul} strong tick={0.5} tone={a.noul >= 0.5 ? "fg" : "muted"} />
              <span className="w-10 text-right tabular-nums">{p2(a.noul)}</span>
            </button>
          </li>
        ))}
      </ul>
      <dl className="grid grid-cols-3 border-t font-mono text-small">
        <div className="border-r px-4 py-2"><dt className="caps text-micro text-muted-foreground">{words.meanYes}</dt><dd className="font-semibold tabular-nums">{p2(mean)}</dd></div>
        <div className="border-r px-4 py-2"><dt className="caps text-micro text-muted-foreground">{words.spread}</dt><dd className={cn("font-semibold tabular-nums", spread > 0.3 && "text-warning-text")}>{p2(spread)}</dd></div>
        <div className="px-4 py-2"><dt className="caps text-micro text-muted-foreground">{words.cost}</dt><dd className="tabular-nums">{votes.some((v) => v.d.cost_usd === null) ? words.unknownCost : usd(votes.reduce((a, v) => a + (v.d.cost_usd ?? 0), 0))}</dd></div>
      </dl>
    </section>
  );
}

/** One map item: each node of the map's body in order, with what it did for this item. */
function ItemDetail({ data, mapPath, index, status, readFile, zoom, shared = false }: { data: RunGraph; mapPath: string; index: number; status: string; readFile: ReadRunFile; zoom: (shown: Zoomed) => void; shared?: boolean }) {
  const words = useLabels();
  // Every body node with a record for this item: a leaf, or a container that decides (a judged route).
  const body = data.graph.nodes.filter((n) => n.path.startsWith(`${mapPath}/body`));
  const records = body.map((n) => ({ n, ds: data.decisions.filter((d) => d.node === n.path && d.item === index), es: data.effects.filter((e) => e.node === n.path && e.item === index) }))
    .filter((r) => !CONTAINERS.has(r.n.kind) || r.ds.length || r.es.length);
  if (status === "pending") return <p className="border border-dashed px-4 py-3 text-body text-muted-foreground">{words.waiting}</p>;
  return (
    <div className="space-y-5">
      {records.map(({ n, ds, es }) => (ds.length || es.length) ? (
        <div key={n.path} className="space-y-3">
          <p className="caps text-label text-muted-foreground">{n.label}</p>
          {es.map((e, k) => <ToolCard key={k} e={e} readFile={readFile} zoom={zoom} compact shared={shared} sibling={stoppedBy(data, e, words)} />)}
          {ds.map((d, k) => <VerdictCard key={d.id ?? k} d={d} readFile={readFile} zoom={zoom} shared={shared} />)}
        </div>
      ) : null)}
      {status === "working" && !records.some((r) => r.ds.length) && <p className="border border-dashed px-4 py-3 text-body text-muted-foreground">{words.inFlight}</p>}
      {status === "held" && !records.some((r) => r.ds.length) && <p className="border border-dashed px-4 py-3 text-body text-muted-foreground">{words.heldNotice}</p>}
    </div>
  );
}

const pct = (p: number) => `${Math.round(p * 100)}%`;
const p2 = (p: number) => p.toFixed(2);

function Bar({ p, strong, tick, tone = "fg" }: { p: number; strong?: boolean; tick?: number; tone?: "fg" | "success" | "warning" | "muted" }) {
  const words = useLabels();
  const fill = { fg: "bg-foreground", success: "bg-success", warning: "bg-warning", muted: "bg-muted-foreground/50" }[tone];
  return (
    <span className="relative block h-2 flex-1 bg-muted">
      <span className={cn("absolute inset-y-0 left-0 transition-[width] duration-slow", strong ? fill : "bg-muted-foreground/45")} style={{ width: pct(Math.max(0, Math.min(1, p))) }} />
      {tick !== undefined && <span className="absolute -inset-y-1 w-px bg-primary" style={{ left: pct(tick) }} title={format(words.thresholdTitle, { value: p2(tick) })} />}
    </span>
  );
}

/** One question and its answer: a bar per option (or P(yes) for a yes/no), the chosen one strong. */
function AnswerRows({ id, q, a, rule }: { id: string; q?: Question; a?: Answer; rule: Rule | null }) {
  const words = useLabels();
  // A pick numbers its options: each one's own text names it.
  const named = (opt: string) => (rule?.kind === "pick" && q?.type === "choice" && typeof q.criteria?.[opt] === "string" ? q.criteria[opt]! : opt);
  const text = q?.instructions ?? id;
  const unsure = rule?.kind === "route" ? rule.unsure : null;
  return (
    <div className="py-2.5">
      <p className="mb-2 text-body leading-snug"><span className="mr-2 font-mono text-label text-muted-foreground">{id}</span>{text}</p>
      {!a ? <p className="font-mono text-small text-muted-foreground">{words.noAnswer}</p>
        : a.type === "refusal" ? <p className="font-mono text-small text-warning-text">{words.refused}</p>
        : a.type === "noul" ? (
          <div className="flex items-center gap-3 font-mono text-small">
            <span className={cn("w-8 font-semibold", a.noul >= 0.5 ? "text-foreground" : "text-muted-foreground")}>{a.noul >= 0.5 ? words.yes.toUpperCase() : words.no.toUpperCase()}</span>
            <Bar p={a.noul} strong tick={0.5} tone={a.noul >= 0.5 ? "fg" : "muted"} />
            <span className="w-24 text-right tabular-nums text-muted-foreground">{words.probability} {p2(a.noul)}</span>
          </div>
        ) : a.type === "box" ? <p className="font-mono text-small">{words.box} {JSON.stringify(a.box)}</p>
        : (
          <div className="space-y-1.5">
            {Object.entries(a.probabilities).sort((x, y) => y[1] - x[1]).slice(0, rule?.kind === "pick" ? 5 : undefined).map(([opt, p]) => {
              const chosen = (a.type === "choice" ? a.choice : String(a.score)) === opt;
              return (
                <div key={opt} className="flex items-center gap-3 font-mono text-small">
                  <span className={cn("truncate", rule?.kind === "pick" ? "w-48" : "w-28", chosen ? "font-semibold" : "text-muted-foreground")} title={named(opt)}>{a.type === "score" ? `${opt} ${a.legend[opt] ?? ""}` : named(opt)}</span>
                  <Bar p={p} strong={chosen} tick={chosen && unsure ? unsure.gte : undefined} />
                  <span className="w-12 text-right tabular-nums text-muted-foreground">{p2(p)}</span>
                </div>
              );
            })}
            {rule?.kind === "pick" && Object.keys(a.probabilities).length > 5 && <p className="font-mono text-label text-muted-foreground">{format(words.extraOptions, { count: Object.keys(a.probabilities).length - 5 })}</p>}
          </div>
        )}
    </div>
  );
}

function ruleText(rule: Rule | null, words: Labels): string {
  if (!rule) return words.noRule;
  switch (rule.kind) {
    case "judge": return words.judgeRule;
    case "route": return rule.unsure ? format(words.routeFallback, { min: p2(rule.unsure.gte), branch: rule.unsure.branch }) : words.routeRule;
    case "pick": return format(words.pickRule, { count: rule.options.length, extra: rule.none ? `, ${words.or} "${rule.none}"` : "" });
    case "ask": return format(words.askRule, { min: p2(rule.gte) });
    case "sift": return rule.keep ? format(words.siftRule, { key: rule.keep.id, measure: rule.keep.measure, min: p2(rule.keep.gte) }) : words.keepAll;
    case "verify": return words.verifyRule;
  }
}

function actionText(d: Decision, words: Labels): string {
  const a = d.action as Record<string, unknown> | null;
  if (a == null) return d.status === "cancelled" ? words.unknownAction : words.noAction;
  if (d.rule?.kind === "route") {
    const conf = d.answers?.branch?.type === "choice" ? d.answers.branch.confidence : undefined;
    return a.unsure ? format(words.belowThreshold, { name: String(a.taken), branch: String(a.branch), confidence: conf !== undefined ? p2(conf) : "?" }) : format(words.tookBranch, { name: String(a.taken ?? a.branch) });
  }
  if (d.rule?.kind === "pick" && typeof a.index === "number") {
    const opt = d.rule.options[a.index];
    return a.none ? format(words.noOptions, { name: d.rule.none ?? words.none }) : format(words.picked, { name: opt !== undefined ? `"${optionName(d, Object.keys(d.questions ?? {})[0] ?? "pick", opt)}"` : `${words.option} ${a.index}` });
  }
  if (typeof a === "object") return Object.entries(a).map(([k, v]) => `${k} = ${typeof v === "object" ? JSON.stringify(v) : String(v)}`).join(" · ");
  return String(a);
}

/** A decision's receipt as a card: who answered, at what cost and speed, each answer, the rule and what it decided. */
export function VerdictCard({ d, readFile, zoom, shared = false }: { d: Decision; readFile: ReadRunFile; zoom: (shown: Zoomed) => void; shared?: boolean }) {
  const words = useLabels();
  const ids = Array.from(new Set([...Object.keys(d.questions ?? {}), ...Object.keys(d.answers ?? {})]));
  const tone = d.status === "answered" ? "success" : d.status === "cancelled" ? "warning" : "error";
  return (
    <section className="border bg-card">
      <header className="flex flex-wrap items-center gap-2 border-b px-4 py-2.5">
        <ProviderChip provider={d.provider} />
        <span className="min-w-0 flex-1 truncate font-mono text-small">{d.model ?? words.defaultModel}</span>
        <Chip tone={tone}>{d.status === "cancelled" ? words.unknownOutcome : d.status === "answered" ? words.answered : words.failed.toLowerCase()}</Chip>
      </header>
      <dl className="grid grid-cols-[minmax(0,1fr)_100px_92px] border-b font-mono text-small">
        <div className="border-r px-4 py-2"><dt className="caps text-micro text-muted-foreground">{Object.keys(d.answers ?? {}).length > 1 && d.rule?.kind !== "route" ? words.leastSure : words.verdict}</dt><dd className="break-words font-semibold">{verdictOf(d, words) ?? "—"}</dd></div>
        <div className="border-r px-4 py-2"><dt className="caps text-micro text-muted-foreground">{words.cost}</dt><dd className="tabular-nums" title={d.cost_basis ?? undefined}>{d.cost_usd == null ? words.unknownCost : usd(d.cost_usd)}</dd></div>
        <div className="px-4 py-2"><dt className="caps text-micro text-muted-foreground">{words.latency}</dt><dd className="tabular-nums">{ms(d.latency_ms)}</dd></div>
      </dl>
      {d.error && <p className={cn("border-b px-4 py-2.5 font-mono text-small", d.status === "cancelled" ? "text-warning-text" : "text-destructive-text")}>{d.error}</p>}
      {!!d.images?.length && (
        <div className="space-y-3 border-b px-4 py-3">
          {/* The run's own file (ref), read through the host; else the provider's URL only when it is http or https: an image
              source is server data. Shared, no source at all: the caption alone says what the model saw. */}
          {d.images.map((img) => ({ img, shown: shared ? undefined : zoomedOf(img) })).filter(({ shown }) => shared || shown).map(({ img, shown }) => (
            <figure key={img.token} className="flex gap-3">
              {shown && <button type="button" className="block shrink-0 border bg-white hover:border-foreground" onClick={() => zoom(shown)} aria-label={format(words.open, { name: img.ref })}>
                <Shown shown={shown} readFile={readFile} alt={format(words.pageSeen, { name: img.token })} className="block h-[155px] w-[120px] object-cover object-top" box="h-[155px] w-[120px]" />
              </button>}
              <figcaption className="min-w-0 flex-1 space-y-1.5 font-mono text-label">
                <p className="caps text-micro text-muted-foreground">{words.modelSaw}</p>
                <p><span className="text-muted-foreground">{words.tokenLabel} </span>{img.token}</p>
                <p className="break-all"><span className="text-muted-foreground">{words.page.toLowerCase()} </span>{img.ref}</p>
                {img.sha256 && <p className="break-all" title={img.sha256}><span className="text-muted-foreground">{words.hashLabel} </span>{img.sha256.slice(0, 16)}…</p>}
                {(img.mime || img.bytes) && <p className="text-muted-foreground">{[img.mime, img.bytes ? format(words.fileSize, { count: Math.round(img.bytes / 1024) }) : null].filter(Boolean).join(" · ")}</p>}
              </figcaption>
            </figure>
          ))}
        </div>
      )}
      <div className="divide-y px-4">{ids.map((id) => <AnswerRows key={id} id={id} q={d.questions?.[id]} a={d.answers?.[id]} rule={d.rule} />)}</div>
      <dl className="space-y-2 border-t px-4 py-3 text-body">
        <div className="flex gap-3"><dt className="caps w-14 shrink-0 pt-0.5 text-micro text-muted-foreground">{words.rule}</dt><dd>{ruleText(d.rule, words)}</dd></div>
        <div className="flex gap-3"><dt className="caps w-14 shrink-0 pt-0.5 text-micro text-muted-foreground">{words.action}</dt><dd className="font-mono text-small">{actionText(d, words)}</dd></div>
      </dl>
      {!!d.evidence?.length && <Citations evidence={d.evidence} />}
      {d.state != null && (
        <details className="group border-t">
          <summary className="caps flex cursor-pointer list-none items-center gap-1.5 px-4 py-2.5 text-label text-muted-foreground hover:text-foreground">
            <ChevronRight className="size-3 transition-transform group-open:rotate-90" aria-hidden /> {words.modelSaw}{d.state_truncated ? ` ${words.stateCut}` : ""}
          </summary>
          <Pre value={d.state} />
        </details>
      )}
    </section>
  );
}

function Citations({ evidence }: { evidence: Evidence[] }) {
  const words = useLabels();
  return (
    <section className="border-t px-4 py-3">
      <p className="caps mb-2 text-micro text-muted-foreground">{words.sources} · {evidence.length}</p>
      <ol className="space-y-3">
        {evidence.map((e, k) => {
          let host = e.url;
          try { host = new URL(e.url).host; } catch { /* shown as given */ }
          // A source's URL is a fetched page's, server data: a link only when it is http or https, else its title as text.
          const href = httpHref(e.url);
          return (
            <li key={k} className="flex gap-3">
              <span className="font-mono text-label text-muted-foreground">{k + 1}</span>
              <div className="min-w-0 flex-1">
                {href
                  ? <a href={href} target="_blank" rel="noreferrer noopener" className="inline-flex items-start gap-1 text-body font-semibold leading-snug hover:underline">{e.title ?? host}<ExternalLink className="mt-0.5 size-3 shrink-0 text-muted-foreground" aria-hidden /></a>
                  : <span className="break-all text-body font-semibold leading-snug">{e.title ?? host}</span>}
                <p className="mt-0.5 flex items-center gap-2 font-mono text-label text-muted-foreground">{host}{e.scope && <span className="border px-1">{e.scope}</span>}</p>
                {e.excerpts.slice(0, 2).map((x, j) => <blockquote key={j} className="mt-1.5 line-clamp-3 border-l-2 border-wf-parallel/[.6] pl-2.5 text-body leading-snug text-muted-foreground">{x}</blockquote>)}
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

/** A tool as a person reads it: an MCP server's (`mcp:<server>/<tool>`) as "<tool> on <server>", any other by its name. */
const toolName = (tool: string, words: Labels) => { const m = mcpCallTool(tool); return m ? format(words.onServer, m) : tool; };
/** The mark beside an MCP server's tool, as the graph's card badges it. */
function McpMark() {
  const words = useLabels();
  return <Chip tone="muted" title={words.mcpHint}><span data-mcp>{words.mcpBadge}</span></Chip>;
}

/** A tool call: its input, and its output (a rendered page shows as its image). */
/** `sibling`: what failed beside a cut call, as the graph knows it (stoppedBy), said as why it stopped. */
export function ToolCard({ e, readFile, zoom, compact = false, shared = false, sibling }: { e: Effect; readFile: ReadRunFile; zoom: (shown: Zoomed) => void; compact?: boolean; shared?: boolean; sibling?: string }) {
  const words = useLabels();
  const raw = e.output;
  // An answer of false, 0 or "" is an answer: only an absent one is not.
  const answered = raw !== null && raw !== undefined;
  const out = (raw && typeof raw === "object" ? raw : null) as { pages?: { page: number; image: string }[]; text?: string; warning?: unknown; error?: { code?: string; message?: string } } | null;
  // A tool's own warning in its answer (an llm call whose model wrote no text): shown, never only inside the output.
  const warning = typeof out?.warning === "string" && out.warning.trim() ? out.warning : null;
  const going = !e.endedAt && !["done", "ok", "failed", "stopped"].includes(e.status);
  const failure = e.error ?? (out?.error ? `${out.error.code ? `${out.error.code}: ` : ""}${out.error.message ?? ""}` : null);
  // A cut call (stopped) says why it stopped, muted: the sibling the graph shows failed, else the words the cut left
  // (often the sibling's failure; a tool's own abort says only that it was aborted). A cut code node records only the
  // bare word "stopped" (packages/serve/src/runner/code-wasm.ts), which says nothing past the status.
  const stopped = e.status === "stopped";
  const cutBy = !stopped ? null : sibling ? format(words.stoppedWhen, { name: sibling }) : failure && failure !== "stopped" ? format(words.stopReason, { reason: failure }) : null;
  const failed = stopped ? null : failure;
  const tone = e.status === "done" || e.status === "ok" ? "success" : e.status === "failed" ? "error" : e.status === "stopped" ? "muted" : "active";
  return (
    <section className="border bg-card">
      <header className="flex items-center gap-2 border-b px-4 py-2.5">
        <span className="caps inline-flex h-5 items-center border border-wf-tool/[.6] bg-wf-tool/[.12] px-1.5 text-micro leading-none text-wf-tool">{words.tool.toLowerCase()}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-small" title={e.tool}>{toolName(e.tool, words)}</span>
        {mcpCallTool(e.tool) && <McpMark />}
        <span className="font-mono text-label tabular-nums text-muted-foreground">{e.endedAt ? ms(span(e.startedAt, e.endedAt)) : ""}</span>
        <Chip tone={tone}>{stateWord(words, e.status)}</Chip>
      </header>
      <div className="space-y-3 px-4 py-3">
        {compact ? <p className="break-all font-mono text-label"><span className="caps mr-2 text-micro text-muted-foreground">{words.input}</span>{JSON.stringify(e.input)}</p>
          : <div><p className="caps mb-1 text-micro text-muted-foreground">{words.input}</p><Pre value={e.input} small /></div>}
        {failed && <p className="font-mono text-small text-destructive-text">{failed}</p>}
        {cutBy && <p className="font-mono text-small text-muted-foreground">{cutBy}</p>}
        {warning && !failure && <p className="font-mono text-small text-warning-text" role="status">{warning}</p>}
        {!!out?.pages?.length && (
          <div className="flex flex-wrap gap-3">
            {out.pages.map((p) => shared ? (
              <span key={p.page} className="border px-2 py-1 font-mono text-label text-muted-foreground">{words.page} {p.page}</span>
            ) : (
              <button key={p.page} type="button" className="block border bg-white hover:border-foreground" onClick={() => zoom({ ref: p.image })} aria-label={format(words.openPage, { page: p.page })}>
                <RunImage file={p.image} readFile={readFile} alt={`${words.page} ${p.page}`} className="block h-[124px] w-[96px] object-cover object-top" box="h-[124px] w-[96px]" />
              </button>
            ))}
          </div>
        )}
        {answered && !failure && <details className="group"><summary className="caps flex cursor-pointer list-none items-center gap-1.5 text-micro text-muted-foreground hover:text-foreground"><ChevronRight className="size-3 transition-transform group-open:rotate-90" aria-hidden /> {words.output}</summary><Pre value={raw} small /></details>}
        {/* A cut code node keeps its receipt as output, so a bare "stopped" error says it stopped whatever output holds. */}
        {stopped && !cutBy && (!answered || failure === "stopped") ? <p className="font-mono text-small text-muted-foreground">{words.stoppedBefore}</p>
          : !answered && !failed && !cutBy && <p className="font-mono text-small text-muted-foreground">{going ? words.running : words.noOutput}</p>}
      </div>
    </section>
  );
}

/** The node as written: its own fields, with its children's bodies left out. */
function Definition({ workflow, path, kind }: { workflow: unknown; path: string; kind: string }) {
  const words = useLabels();
  const n = at(workflow, path) as Record<string, unknown> | undefined;
  if (!n) return null;
  const own = Object.fromEntries(Object.entries(n).map(([k, v]) => [k,
    (k === "steps" || (k === "branches" && kind === "parallel")) && Array.isArray(v) ? `… ${format(v.length === 1 ? words.oneNode : words.manyNodes, { count: v.length })}` : k === "body" ? words.body : k === "branches" && kind === "route" && v && typeof v === "object" ? Object.fromEntries(Object.entries(v as Record<string, { criteria?: string }>).map(([b, x]) => [b, x?.criteria ?? "…"])) : v]));
  return (
    <details className="group border">
      <summary className="caps flex cursor-pointer list-none items-center gap-1.5 px-4 py-2.5 text-label text-muted-foreground hover:text-foreground">
        <ChevronRight className="size-3 transition-transform group-open:rotate-90" aria-hidden /> {words.definition} <span className="normal-case tracking-normal">{path}</span>
      </summary>
      <Pre value={own} />
    </details>
  );
}

function Pre({ value, small }: { value: unknown; small?: boolean }) {
  return <pre className={cn("overflow-auto whitespace-pre-wrap break-words border-t bg-background px-4 py-3 font-mono leading-[1.6]", small ? "max-h-48 border text-label" : "max-h-80 text-small")}>{JSON.stringify(value, null, 2)}</pre>;
}

/** An image the drawer shows: a run's own file, by its ref, or a provider's http(s) URL, which is not the server's. */
type Zoomed = { ref: string } | { url: string };

/** A decision's image as the drawer shows it: its run file when it names one, else its provider's URL when that is http or
 *  https, else none. */
const zoomedOf = (img: NonNullable<Decision["images"]>[number]): Zoomed | undefined => {
  if (img.ref) return { ref: img.ref };
  const url = httpHref(img.url);
  return url ? { url } : undefined;
};

function Shown({ shown, readFile, alt, className, box }: { shown: Zoomed; readFile: ReadRunFile; alt: string; className: string; box: string }) {
  return "ref" in shown ? <RunImage file={shown.ref} readFile={readFile} alt={alt} className={className} box={box} /> : <img src={shown.url} alt={alt} className={className} loading="lazy" />;
}

/** A run file's image: read as a Blob through the host's `readFile` and drawn from an object URL made here, revoked when
 *  the image goes or shows another file. The read is keyed by the file alone: a host that passes a new function each
 *  render (the live graph is read every second) reads nothing again. It starts once its place nears the view, as a lazy
 *  `<img>` would (a document's fifty pages are not read at once beside the graph's own reads), or at once where the
 *  browser cannot tell. While it reads, a sentence in the image's place (`box`, its size); a read that failed names the
 *  file. */
function RunImage({ file, readFile, alt, className, box }: { file: string; readFile: ReadRunFile; alt: string; className: string; box: string }) {
  const words = useLabels();
  const read = useRef(readFile);
  read.current = readFile;
  const place = useRef<HTMLSpanElement | null>(null);
  const [near, setNear] = useState(() => typeof IntersectionObserver === "undefined");
  const [image, setImage] = useState<{ file: string; url: string } | { file: string; error: string } | null>(null);
  useEffect(() => {
    if (near || !place.current) return;
    const seen = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) setNear(true); }, { rootMargin: "200px" });
    seen.observe(place.current);
    return () => seen.disconnect();
  }, [near]);
  useEffect(() => {
    if (!near) return;
    const ctl = new AbortController();
    let url: string | undefined;
    read.current(file, ctl.signal).then((blob) => {
      if (ctl.signal.aborted) return;
      url = URL.createObjectURL(blob);
      setImage({ file, url });
    }, (e: unknown) => {
      if (!ctl.signal.aborted) setImage({ file, error: e instanceof Error ? e.message : String(e) });
    });
    // What this read drew goes with its URL: a file that comes back (a map's item 1, item 2, then item 1 again) is read
    // again, never drawn from the URL revoked here.
    return () => {
      ctl.abort();
      if (url) URL.revokeObjectURL(url);
      setImage(null);
    };
  }, [file, near]);
  const now = image?.file === file ? image : null;
  if (now && "url" in now) return <img src={now.url} alt={alt} className={className} />;
  return (
    <span ref={place} role="status" className={cn("flex items-center justify-center overflow-hidden break-all bg-card p-2 text-center font-mono text-micro", now ? "text-destructive-text" : "text-muted-foreground", box)}>
      {now ? format(words.readError, { file, error: now.error }) : format(words.reading, { file })}
    </span>
  );
}

function Zoom({ shown, readFile, onClose }: { shown: Zoomed; readFile: ReadRunFile; onClose: () => void }) {
  const words = useLabels();
  return (
    <Dialog open onClose={onClose} title={words.pageImage} size="full">
      <Shown shown={shown} readFile={readFile} alt={words.page} className="mx-auto max-h-full max-w-full border bg-white" box="mx-auto h-40 w-full border" />
    </Dialog>
  );
}
