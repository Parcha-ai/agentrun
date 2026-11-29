import type * as React from "react";
import { Chip } from "@/components/ui/chip";
import { markdown } from "@/lib/format";
import { type Criterion, type Entry, ordered, type Scorecard as Card, shareOf } from "@/lib/scorecard";
import { cn } from "@/lib/utils";

/** A score's words beside its bar: a whole number as it is, an expected level to one place, on its scale. */
const scoreWords = (score: number, c: Criterion) => `${Number.isInteger(score) ? score : score.toFixed(1)}/${c.max}`;
const percent = (p: number) => `${Math.round(p * 100)}%`;
const SEVERITY = { high: "error", medium: "warning", low: "plain" } as const;

/** One score: a bar its length on the criterion's scale, with the number beside it (the bar is never the only telling). */
function Score({ score, c, sure }: { score: number | undefined; c: Criterion; sure?: number }) {
  if (score === undefined) return <span className="text-muted-foreground">-</span>;
  return (
    <span className="flex min-w-0 items-center gap-2" title={sure === undefined ? undefined : `The judge was ${percent(sure)} sure of this score.`}>
      <span aria-hidden className="h-1.5 w-full min-w-8 max-w-24 bg-muted">
        <span className="block h-full bg-foreground/70 transition-[width] duration-slow" style={{ width: percent(shareOf(score, c)) }} />
      </span>
      <span className="shrink-0 font-mono text-small tabular-nums">{scoreWords(score, c)}</span>
    </span>
  );
}

/** A scorecard (lib/scorecard.ts): who won, every entry's scores on every criterion, what the judge said of each, and its
 *  report. `name` says what an entry's id stands for (a race names the lane), and is the id itself by default. Any
 *  judge's output that reads as a scorecard shows here, whatever it judged. */
export function Scorecard({ card, name = (id) => id, className }: { card: Card; name?: (id: string) => React.ReactNode; className?: string }) {
  const entries = ordered(card);
  const wins = entries.some((e) => e.win !== undefined);
  const verdicts = entries.some((e) => e.verdict);
  const found = entries.filter((e) => e.strengths?.length || e.issues?.length);
  return (
    <div data-scorecard className={cn("min-w-0 space-y-4", className)}>
      {card.winner && (
        <p data-scorecard-winner className="flex flex-wrap items-center gap-2 text-lead">
          <Chip tone="success">Winner</Chip>
          <span className="font-semibold">{name(card.winner.id)}</span>
          {card.winner.probability !== undefined && <span className="font-mono text-small text-muted-foreground">{percent(card.winner.probability)} likely the best, by the judge</span>}
        </p>
      )}
      <div className="overflow-x-auto">
        <table aria-label="Scores" className="w-full border-collapse text-left text-body">
          <thead>
            <tr className="border-b">
              <th scope="col" className="caps py-2 pr-4 text-label font-normal text-muted-foreground">Entry</th>
              {card.criteria.map((c) => <th key={c.id} scope="col" className="caps py-2 pr-4 text-label font-normal text-muted-foreground">{c.id}</th>)}
              {wins && <th scope="col" className="caps py-2 pr-4 text-label font-normal text-muted-foreground">Best?</th>}
              {verdicts && <th scope="col" className="caps py-2 text-label font-normal text-muted-foreground">Verdict</th>}
            </tr>
          </thead>
          <tbody>
            {entries.map((e) => (
              <tr key={e.id} data-scorecard-entry={e.id} className="border-b align-top last:border-b-0">
                <th scope="row" className="py-2 pr-4 font-normal">
                  <span className="flex items-center gap-2">
                    <span className="font-mono text-small text-muted-foreground">{e.id}</span>
                    <span className="min-w-0">{name(e.id)}</span>
                  </span>
                </th>
                {card.criteria.map((c) => <td key={c.id} className="py-2 pr-4"><Score score={e.scores[c.id]} c={c} sure={e.confidence?.[c.id]} /></td>)}
                {wins && <td className="py-2 pr-4 font-mono text-small tabular-nums">{e.win === undefined ? "-" : percent(e.win)}</td>}
                {verdicts && <td className="py-2 text-body">{e.verdict}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {found.length > 0 && (
        <div className="grid gap-3 md:grid-cols-2">
          {found.map((e) => <Findings key={e.id} entry={e} name={name(e.id)} />)}
        </div>
      )}
      {card.summary && <article data-scorecard-summary className="report max-w-none border-t pt-4" dangerouslySetInnerHTML={{ __html: markdown(card.summary) }} />}
    </div>
  );
}

/** What the judge found in one entry: its strengths, then its issues by how much they matter, each with its evidence. */
function Findings({ entry, name }: { entry: Entry; name: React.ReactNode }) {
  const rank = { high: 0, medium: 1, low: 2 };
  const issues = [...(entry.issues ?? [])].sort((a, b) => rank[a.severity] - rank[b.severity]);
  return (
    <section data-scorecard-findings={entry.id} className="min-w-0 border bg-card p-4">
      <h4 className="mb-2 flex items-center gap-2 text-body font-semibold"><span className="font-mono text-small text-muted-foreground">{entry.id}</span>{name}</h4>
      {entry.strengths?.length ? (
        <ul className="mb-2 list-disc space-y-1 pl-5 text-body">
          {entry.strengths.map((s, i) => <li key={i}>{s}</li>)}
        </ul>
      ) : null}
      {issues.length > 0 && (
        <ul className="space-y-2">
          {issues.map((x, i) => (
            <li key={i} className="text-body">
              <span className="flex items-start gap-2"><Chip tone={SEVERITY[x.severity]}>{x.severity}</Chip><span>{x.what}</span></span>
              {x.evidence && <span className="mt-1 block pl-1 font-mono text-small text-muted-foreground">{x.evidence}</span>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
