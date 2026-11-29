// A scorecard: entries scored on a few criteria, a winner, and what a judge said about each. Two judges write one today:
// a workflow of Jev decisions (a `sift` that scores every entry on a rubric and a `pick` that names the best, as
// packages/agentrun/lib/race/answer-judge.json asks), and a judge agent whose output schema is an evaluation (as
// packages/agentrun/lib/race/deep-judge.json's). Neither knows what it judges: entries are ids, and the page that shows
// a scorecard says what each id stands for. Any app whose judge writes either shape gets the same view.

/** One criterion: its id (a column) and the scale its scores are on. */
export type Criterion = { id: string; min: number; max: number };
/** A judge's finding about one entry: how much it matters, what it is, and where the judge saw it. */
export type Issue = { severity: "high" | "medium" | "low"; what: string; evidence: string };
export type Entry = {
  id: string;
  /** Each criterion's score, on its scale. A Jev score is the expected level, so it may fall between two. */
  scores: Record<string, number>;
  /** How sure the judge was of each score, 0 to 1, where it says (Jev's confidence). */
  confidence?: Record<string, number>;
  /** The judge's chance that this entry is the best one, where it gives one (Jev's pick). */
  win?: number;
  verdict?: string;
  strengths?: string[];
  issues?: Issue[];
};
export type Scorecard = {
  criteria: Criterion[];
  entries: Entry[];
  winner?: { id: string; probability?: number };
  /** Entry ids, best first, where the judge ranked them. */
  ranking?: string[];
  /** The judge's report, Markdown. */
  summary?: string;
};

const objectOf = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const numberOf = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const stringsOf = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : []);

/** A Jev decision workflow's output, read as a scorecard: its whole state (the workflow names no output path), with a
 *  `sift` at `scores` (items with their `id`, and per item the raw answers: a score's expected level and its legend, a
 *  yes/no's probability) and a `pick` at `winner` (the item, and its choice's probabilities in `winner$answers`). Null
 *  when the output is not that shape. A criterion's scale is its legend's levels; a yes/no question is 0 to 1. */
export function fromDecisions(output: unknown): Scorecard | null {
  const state = objectOf(output);
  const sift = objectOf(state?.scores);
  const items = Array.isArray(sift?.items) ? sift.items : null;
  const answers = Array.isArray(sift?.answers) ? sift.answers : null;
  if (!items || !answers || items.length !== answers.length) return null;
  const criteria = new Map<string, Criterion>();
  const entries: Entry[] = [];
  for (let i = 0; i < items.length; i++) {
    const id = objectOf(items[i])?.id;
    const asked = objectOf(objectOf(answers[i])?.answers);
    if (typeof id !== "string" || !asked) return null;
    const scores: Record<string, number> = {}, confidence: Record<string, number> = {};
    for (const [q, raw] of Object.entries(asked)) {
      const a = objectOf(raw);
      const value = a?.type === "score" ? numberOf(a.score) : a?.type === "noul" ? numberOf(a.noul) : undefined;
      if (value === undefined) continue;
      const levels = Object.keys(objectOf(a?.legend) ?? {}).map(Number).filter(Number.isFinite);
      if (!criteria.has(q)) criteria.set(q, { id: q, min: a?.type === "score" && levels.length ? Math.min(...levels) : 0, max: a?.type === "score" && levels.length ? Math.max(...levels) : 1 });
      scores[q] = value;
      const c = numberOf(a?.confidence);
      if (c !== undefined) confidence[q] = c;
    }
    entries.push({ id, scores, ...(Object.keys(confidence).length ? { confidence } : {}) });
  }
  const card: Scorecard = { criteria: [...criteria.values()], entries };
  const pick = objectOf(state?.winner);
  const winnerId = objectOf(pick?.item)?.id;
  const choice = objectOf(objectOf(objectOf(state?.["winner$answers"])?.answers)?.pick);
  const probabilities = objectOf(choice?.probabilities);
  if (probabilities) entries.forEach((e, i) => { const p = numberOf(probabilities[`item_${i}`]); if (p !== undefined) e.win = p; });
  if (typeof winnerId === "string") {
    const index = numberOf(pick?.index);
    card.winner = { id: winnerId, ...(index !== undefined && entries[index]?.win !== undefined ? { probability: entries[index].win } : {}) };
  }
  return card;
}

const SEVERITIES = new Set(["high", "medium", "low"]);

/** A judge agent's evaluation, read as a scorecard: `entries` each with an `id`, integer `scores` (every criterion on
 *  `scale`, the agent's output schema's), a `verdict`, `strengths` and `issues`; `winner`, `ranking` and `summary`. Null
 *  when it is not that shape. Criteria are in the order the first entry gives them. */
export function fromEvaluation(output: unknown, scale: { min: number; max: number } = { min: 1, max: 5 }): Scorecard | null {
  const o = objectOf(output);
  if (!o || !Array.isArray(o.entries)) return null;
  const entries: Entry[] = [];
  const ids: string[] = [];
  for (const raw of o.entries) {
    const e = objectOf(raw);
    const scores = objectOf(e?.scores);
    if (typeof e?.id !== "string" || !scores) return null;
    const read: Record<string, number> = {};
    for (const [k, v] of Object.entries(scores)) { const n = numberOf(v); if (n !== undefined) { read[k] = n; if (!ids.includes(k)) ids.push(k); } }
    const issues = (Array.isArray(e.issues) ? e.issues : []).map(objectOf).filter((x): x is Record<string, unknown> => !!x && typeof x.what === "string")
      .map((x) => ({ severity: (SEVERITIES.has(String(x.severity)) ? x.severity : "low") as Issue["severity"], what: String(x.what), evidence: typeof x.evidence === "string" ? x.evidence : "" }));
    entries.push({ id: e.id, scores: read, ...(typeof e.verdict === "string" ? { verdict: e.verdict } : {}), strengths: stringsOf(e.strengths), issues });
  }
  return {
    criteria: ids.map((id) => ({ id, ...scale })),
    entries,
    ...(typeof o.winner === "string" ? { winner: { id: o.winner } } : {}),
    ...(Array.isArray(o.ranking) ? { ranking: stringsOf(o.ranking) } : {}),
    ...(typeof o.summary === "string" ? { summary: o.summary } : {}),
  };
}

/** A score as a share of its criterion's scale, 0 to 1, for a bar. */
export const shareOf = (score: number, c: Criterion) => (c.max > c.min ? Math.min(1, Math.max(0, (score - c.min) / (c.max - c.min))) : 0);

/** The entries in the order to show them: the judge's ranking when it gave one, else by the mean share of their scores
 *  (best first), the winner first either way. Ties keep the order given. */
export function ordered(card: Scorecard): Entry[] {
  const mean = (e: Entry) => {
    const shares = card.criteria.filter((c) => e.scores[c.id] !== undefined).map((c) => shareOf(e.scores[c.id], c));
    return shares.length ? shares.reduce((a, b) => a + b, 0) / shares.length : 0;
  };
  const rank = (e: Entry) => {
    const at = card.ranking?.indexOf(e.id) ?? -1;
    return at < 0 ? Number.MAX_SAFE_INTEGER : at;
  };
  return card.entries
    .map((e, i) => ({ e, i }))
    .sort((a, b) => Number(b.e.id === card.winner?.id) - Number(a.e.id === card.winner?.id) || rank(a.e) - rank(b.e) || mean(b.e) - mean(a.e) || a.i - b.i)
    .map(({ e }) => e);
}
