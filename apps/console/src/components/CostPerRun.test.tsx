import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { CostChart, CostPerRun, HOW } from "./CostPerRun";
import SAMPLE from "./CostPerRun.sample.json";
import { ClientError, type Client } from "@/lib/client";
import { blocksOf, blockSizeOf, level, nearest, niceAxis, pct, placed, plotted, rollingMean, runTicks, timesOf, usd, windowOf, yTopOf } from "@/lib/costPerRun";
import { EMPTY_BILL } from "@/lib/learningBill.fixture";
import type { CostRun, LearningCost, Promotion } from "@/lib/v2";

// The cost per run chart (GET /v2/agents/{id}/learning/cost): the invented invoice-sorter agent's 80 runs, its cost
// falling from about $0.89 by hand to about $0.12 over the runs its learned workflow serves once it takes over at run 21
// (the one run by hand after it is no served run).
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const sample = SAMPLE as unknown as LearningCost;
// The sample with run 44's cost unknown, as a server reads it: no times-cheaper figure, the run named in `withheld`.
const unknownRun: LearningCost = {
  ...sample,
  runs: sample.runs.map((r) => (r.n === 44 ? { ...r, cost_usd: null, total_usd: null } : r)),
  unknown_cost_runs: 1,
  summary: { ...sample.summary, after: { runs: 58, mean_usd: 0.115695 }, times_cheaper: null, hand_backs: { ran: 59, back: 3, cut: 0 }, withheld: { unknown: 1, at_most: 0 } },
};
let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => { act(() => root?.unmount()); root = undefined; document.body.innerHTML = ""; });

function draw(data: LearningCost, on = true, width = 900, promotions: Promotion[] = []) {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(createElement(CostChart, { data, on, width, promotions })));
  return host;
}
const text = (host: HTMLElement) => host.textContent ?? "";
const run = (n: number, path: CostRun["path"], total: number | null): CostRun => ({ n, run_id: `run_${n}`, started_at: new Date(Date.UTC(2026, 9, 1, n)).toISOString(), path, workflow: path === "agent" ? null : "sort", digest: path === "agent" ? null : "d".repeat(16), took_over: false, audited: false, cost_usd: total, cost_upper_bound: false, learning_usd: total === null ? null : 0, total_usd: total });
/** A replay run started after job `after` (half an hour on): it does no job, so it has no number. */
const replayRun = (id: string, after: number, total: number | null): CostRun => ({ ...run(after, "replay", total), n: null, run_id: id, started_at: new Date(Date.UTC(2026, 9, 1, after, 30)).toISOString() });
const series = (runs: CostRun[], summary: Partial<LearningCost["summary"]> = {}): LearningCost => ({ agent: "a", runs, total_runs: runs.length, unknown_cost_runs: runs.filter((r) => r.total_usd === null).length, unknown_path_runs: 0, summary: { takeover: null, before: null, after: null, after_state: summary.after ? "priced" : "no_served_runs", times_cheaper: null, hand_backs: null, withheld: null, replay: null, ...summary }, workflows: [], bill: EMPTY_BILL });

describe("the chart's arithmetic", () => {
  it("plots only runs whose all-in cost is known", () => {
    expect(plotted(sample.runs)).toHaveLength(80);
    expect(plotted(unknownRun.runs)).toHaveLength(79);
    expect(plotted(unknownRun.runs).some((r) => r.n === 44)).toBe(false);
  });
  it("draws a trailing mean, fewer runs at the start", () => {
    const points = plotted([run(1, "agent", 1), run(2, "agent", 3), run(3, "agent", 5), run(4, "workflow", 1)]);
    expect(rollingMean(points, 3)).toEqual([1, 2, 3, 3]);
  });
  it("sizes the window from 3 to 25 runs", () => {
    expect([windowOf(2), windowOf(80), windowOf(300), windowOf(10_000)]).toEqual([3, 5, 20, 25]);
  });
  it("puts the y axis' top over the 95th percentile, and counts the runs above it", () => {
    const points = plotted(sample.runs);
    const { top, above } = yTopOf(points, rollingMean(points, 5), sample.summary.before!.mean_usd);
    expect(top).toBeLessThan(2.4);
    expect(above).toBe(1);
  });
  it("ticks whole runs and finds the run nearest a point", () => {
    expect(runTicks(1, 80, 7)).toEqual([1, 20, 40, 60, 80]);
    expect(runTicks(3, 3)).toEqual([3]);
    expect(nearest(plotted(unknownRun.runs), 44.2)).toBe(43);
  });
  it("says a dollar figure with two to four places under a dollar", () => {
    expect([usd(0), usd(0.5), usd(0.1405), usd(0.00004), usd(2.399)]).toEqual(["$0", "$0.50", "$0.1405", "<$0.0001", "$2.40"]);
    expect([level(0.889921), level(0.127661), level(0.0123), level(1.5)]).toEqual(["$0.890", "$0.128", "$0.0123", "$1.50"]);
  });
});

describe("the ratio format", () => {
  it("says a tenth under 10x and a whole number from 10x, one format for the headline card and the chart", () => {
    expect([timesOf(7), timesOf(7.4), timesOf(6.953), timesOf(9.94), timesOf(9.96), timesOf(10), timesOf(12.4), timesOf(0.5), timesOf(104.6)]).toEqual(["7.0x", "7.4x", "7.0x", "9.9x", "10x", "10x", "12x", "0.5x", "105x"]);
  });
  it("rounds once: 10.46 is 10x, not 11x", () => {
    expect([timesOf(10.46), timesOf(9.96), timesOf(7.04)]).toEqual(["10x", "10x", "7.0x"]);
  });
});

describe("the execution mix's arithmetic", () => {
  it("cuts every run, its cost known or not, one a column up to 20, then into blocks of 5 or more, about 20 blocks at most", () => {
    expect([blockSizeOf(3), blockSizeOf(20), blockSizeOf(21), blockSizeOf(80), blockSizeOf(400), blockSizeOf(1000)]).toEqual([1, 1, 5, 5, 20, 50]);
    // A plot that gives each run a column 4px wide draws a run a column however many there are; a narrower one, blocks.
    expect([blockSizeOf(80, 560), blockSizeOf(80, 320), blockSizeOf(80, 319), blockSizeOf(400, 1600), blockSizeOf(1000, 1600)]).toEqual([1, 1, 5, 1, 50]);
    const blocks = blocksOf(sample.runs, 5);
    expect(blocks).toHaveLength(16);
    expect(blocks[4]).toEqual({ from: 21, to: 25, runs: 5, counts: { agent: 1, handed_back: 1, workflow: 3, replay: 0 } });
    const short = blocksOf(sample.runs.slice(0, 7), 5);
    expect(short.map((b) => [b.from, b.to, b.runs])).toEqual([[1, 5, 5], [6, 7, 2]]);
    expect([pct(3, 5), pct(1, 3), pct(0, 0)]).toEqual(["60%", "33%", "0%"]);
  });
  // One numbering (tab polish): the mix counts the runs that do a job, as the bill numbers them; a replay is in no block.
  it("counts only the runs that do a job: a replay is in no block, never NaN", () => {
    const mixed = blocksOf([run(1, "agent", 0.5), replayRun("p1", 1, 0.1), replayRun("p2", 1, 0.1), run(2, "workflow", 0.1)], 5);
    expect(mixed.map((b) => [b.from, b.to, b.runs, b.counts])).toEqual([[1, 2, 2, { agent: 1, handed_back: 0, workflow: 1, replay: 0 }]]);
  });
  it("spreads the replays between two jobs evenly across the gap (before the first job and after the last, across the half a run the plot shows), never on a number of its own", () => {
    const runs = [replayRun("p0", 0, 0.1), run(1, "agent", 0.5), replayRun("p1", 1, 0.1), replayRun("p2", 1, 0.1), run(2, "workflow", 0.1), replayRun("p3", 2, 0.1)];
    expect(placed(runs).map((r) => [r.run_id, r.at])).toEqual([["p0", 0.75], ["run_1", 1], ["p1", 1 + 1 / 3], ["p2", 1 + 2 / 3], ["run_2", 2], ["p3", 2.25]]);
    const points = plotted(runs);
    expect(points.map((p) => p.at)).toEqual([0.75, 1, 1 + 1 / 3, 1 + 2 / 3, 2, 2.25]);
    // Each replay between the same two jobs has a place of its own, so a hover reaches every one (nearest keeps the first on a tie).
    expect([nearest(points, 1.3), nearest(points, 1.7)].map((i) => points[i]!.run_id)).toEqual(["p1", "p2"]);
  });
  it("steps the cost axis cleanly from 0 to its top: never a quarter of 5", () => {
    expect(niceAxis(0.005).ticks).toEqual([0, 0.001, 0.002, 0.003, 0.004, 0.005]);
    expect(niceAxis(1).ticks).toEqual([0, 0.2, 0.4, 0.6, 0.8, 1]);
    expect(niceAxis(0.25).ticks).toEqual([0, 0.05, 0.1, 0.15, 0.2, 0.25]);
    expect(niceAxis(2).ticks).toEqual([0, 0.5, 1, 1.5, 2]);
  });
  it("puts a nice top just above the max, five steps or fewer: $1.18 reads to $1.25, never $2", () => {
    expect(niceAxis(1.18)).toEqual({ top: 1.25, ticks: [0, 0.25, 0.5, 0.75, 1, 1.25] });
    expect(niceAxis(0.9).top).toBe(1);
    expect(niceAxis(5).top).toBe(5);
    expect(niceAxis(5.01)).toEqual({ top: 6, ticks: [0, 2, 4, 6] });
    expect(niceAxis(0.0296).top).toBe(0.03);
    expect(niceAxis(0).top).toBe(1);
  });
});

describe("CostChart", () => {
  it("shows the drop: the levels before and after, the takeover, and how many times cheaper", () => {
    const host = draw(sample);
    expect(text(host)).toContain("$0.890 a run before takeover, $0.116 all-in over 59 served runs after: 7.7x cheaper · 5% handed back since");
    expect(text(host)).toContain("Workflow took over, run 21");
    expect(text(host)).toContain("Before $0.890");
    expect(text(host)).toContain("After $0.116");
    expect(text(host).match(/7\.7x/g), "one ratio, said once").toHaveLength(1);
    expect(text(host)).toContain("Rolling mean of 5 runs");
    expect(text(host)).toContain("1 run costs more than");
    expect(text(host)).not.toContain("cost is not known");
    act(() => root?.unmount());
    expect(text(draw(unknownRun))).toContain("1 run's cost is not known: left out.");
  });
  it("the hand-back rate is the server's, over every run since the takeover, never the latest runs the chart read", () => {
    // The chart read only runs it answered alone; the summary counts the hand-backs before them.
    const host = draw(series([run(1, "agent", 0.9), run(2, "workflow", 0.1), run(3, "workflow", 0.1)], { takeover: { n: 2, run_id: "r2" }, before: { runs: 1, mean_usd: 0.9 }, after: { runs: 2, mean_usd: 0.1 }, hand_backs: { ran: 40, back: 10, cut: 0 } }));
    expect(text(host)).toContain("25% handed back since");
    // A run a restart cut mid-call is no hand-back of the workflow's: said apart, never in the rate.
    act(() => root?.unmount());
    const cut = draw(series([run(1, "agent", 0.9), run(2, "workflow", 0.1), run(3, "workflow", 0.1)], { takeover: { n: 2, run_id: "r2" }, before: { runs: 1, mean_usd: 0.9 }, after: { runs: 2, mean_usd: 0.1 }, hand_backs: { ran: 40, back: 10, cut: 2 } }));
    expect(text(cut)).toContain("25% handed back since; 2 cut by a restart");
  });
  it("before any workflow has finished a run, the mix's last words say who did, not 0% by the workflow", () => {
    const host = draw(series([run(1, "agent", 0.002), run(2, "agent", 0.003), run(3, "handed_back", 0.002)]));
    const mix = host.querySelector('[data-testid="execution-mix"]')!;
    expect(mix.textContent).toContain("Last 3 runs: 67% by the agent, 33% handed back");
    expect(mix.textContent).not.toContain("by the learned workflow");
  });
  it("labels the levels off the data: in a gutter right of the plot, pushed apart, and none on a phone (the legend and headline say them)", () => {
    const host = draw(sample);
    const labels = [...host.querySelectorAll<SVGTextElement>('[data-testid="level-label"]')];
    expect(labels.map((l) => l.textContent)).toEqual(["Before $0.890", "After $0.116"]);
    const right = Math.max(...[...host.querySelectorAll("svg[aria-hidden] circle")].map((c) => Number(c.getAttribute("cx"))));
    for (const l of labels) expect(Number(l.getAttribute("x"))).toBeGreaterThan(right);
    const [a, b] = labels.map((l) => Number(l.getAttribute("y")));
    expect(Math.abs(a! - b!)).toBeGreaterThanOrEqual(12);
    act(() => root?.unmount()); document.body.innerHTML = "";
    const phone = draw(sample, true, 390);
    expect(phone.querySelectorAll('[data-testid="level-label"]')).toHaveLength(0);
    expect(text(phone)).not.toContain("Served after takeover");
  });
  it("carries the takeover marker down through the mix as one line on the left edge of the takeover's block, never a ring cutting a column", () => {
    // A phone's plot has no room for a column a run: the 80 runs are in blocks of 5.
    const mix = draw(sample, true, 390).querySelector<HTMLElement>('[data-testid="execution-mix"]')!;
    const marker = mix.querySelector('[data-testid="mix-takeover"]')!;
    const paths = [...marker.querySelectorAll("path")];
    expect(paths.map((p) => p.getAttribute("class"))).toEqual(["stroke-chart-workflow"]);
    // Runs 21 to 25 are a whole block starting at the takeover: its hover target begins where the line is.
    const targets = [...mix.querySelectorAll("svg g")].map((g) => g.querySelector("rect")).filter((r): r is SVGRectElement => !!r && r.getAttribute("fill-opacity") === "0");
    const edge = Number(targets[4]!.getAttribute("x"));
    expect(Number(/^M([\d.]+),/.exec(paths[0]!.getAttribute("d")!)![1])).toBeCloseTo(edge, 1);
  });
  it("tiles the mix in whole blocks on the run axis: every block as wide as the others, the last one alone shorter, no gap between", () => {
    const mix = draw(sample, true, 390).querySelector<HTMLElement>('[data-testid="execution-mix"]')!;
    const targets = [...mix.querySelectorAll("svg g")].map((g) => g.querySelector("rect")).filter((r): r is SVGRectElement => !!r && r.getAttribute("fill-opacity") === "0");
    const spans = targets.map((r) => [Number(r.getAttribute("x")), Number(r.getAttribute("width"))] as const);
    expect(spans).toHaveLength(16);
    for (let i = 1; i < spans.length; i++) expect(spans[i]![0]).toBeCloseTo(spans[i - 1]![0] + spans[i - 1]![1], 1);
    for (const [, w] of spans) expect(w).toBeCloseTo(spans[0]![1], 1);
  });
  it("gives a run whose cost is unknown its own column even when the last runs are unknown", () => {
    const host = draw(series([run(1, "agent", 0.5), run(2, "agent", 0.5), run(3, "agent", null), run(4, "handed_back", null), run(5, "workflow", null)]));
    const mix = host.querySelector<HTMLElement>('[data-testid="execution-mix"]')!;
    const xs = [...mix.querySelectorAll("svg g")].map((g) => g.querySelector("rect")).filter((r): r is SVGRectElement => !!r && r.getAttribute("fill-opacity") === "0").map((r) => Number(r.getAttribute("x")));
    expect(new Set(xs.map((v) => Math.round(v))).size).toBe(5);
  });
  it("says how many runs' path and cost are not known, left out, never drawn as the agent's at $0", () => {
    const host = draw({ ...sample, unknown_path_runs: 2 });
    expect(text(host)).toContain("2 runs' path and cost are not known: left out.");
    expect(text(draw({ ...sample, unknown_path_runs: 1 }))).toContain("1 run's path and cost are not known: left out.");
    expect(text(draw(sample))).not.toContain("path and cost are not known");
  });
  it("names each path in the legend with its runs, and colours its dots by a chart token", () => {
    const host = draw(sample);
    const legend = host.querySelector("figcaption")!.textContent!;
    expect(legend).toContain("By the agent 21");
    expect(legend).toContain("Handed back 3");
    expect(legend).toContain("Learned workflow 56");
    const dots = [...host.querySelectorAll("svg[aria-hidden] circle")].filter((c) => c.getAttribute("r") === "3");
    expect(dots).toHaveLength(80);
    expect([...draw(unknownRun).querySelectorAll("svg[aria-hidden] circle")].filter((c) => c.getAttribute("r") === "3")).toHaveLength(79);
    expect(new Set(dots.map((c) => c.getAttribute("class")))).toEqual(new Set(["fill-chart-agent", "fill-chart-handed-back", "fill-chart-workflow"]));
  });
  it("shows a run's readout as the arrow keys step to it, and a table of every run", () => {
    const host = draw(sample);
    const plot = host.querySelector<HTMLElement>("[tabindex='0']")!;
    act(() => { plot.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true })); });
    act(() => { for (let i = 0; i < 20; i++) plot.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
    const live = host.querySelector("[aria-live]")!.textContent!;
    expect(live).toMatch(/^Run 21, \$0\.\d+ all-in, Learned workflow: sort-invoice, Workflow revision a12596c$/);
    const rows = host.querySelectorAll("details tbody tr");
    expect(rows).toHaveLength(80);
    expect(rows[43]!.textContent).not.toContain("unknown");
    act(() => root?.unmount());
    expect(draw(unknownRun).querySelectorAll("details tbody tr")[43]!.textContent).toContain("unknown");
  });
  it("never says no learned workflow ran on a run that took the workflow path with its revision unknown", () => {
    const host = draw({ ...sample, runs: sample.runs.map((r) => (r.n === 21 ? { ...r, digest: null } : r)) });
    const plot = host.querySelector<HTMLElement>("[tabindex='0']")!;
    act(() => { plot.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true })); });
    act(() => { for (let i = 0; i < 20; i++) plot.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
    const live = host.querySelector("[aria-live]")!.textContent!;
    expect(live).toMatch(/^Run 21, \$0\.\d+ all-in, Learned workflow: sort-invoice$/);
    expect(live).not.toContain("No learned workflow ran");
  });
  it("draws a column a run while the plot gives each one room: who finished each run reads run by run, the last 20 runs' share said", () => {
    const mix = draw(sample).querySelector<HTMLElement>('[data-testid="execution-mix"]')!;
    expect(mix.textContent).toContain("Who finished each run");
    expect(mix.textContent).not.toContain(", by ");
    expect(mix.textContent).toContain("Last 20 runs: 100% by the learned workflow");
    // 80 runs, 80 columns, each one path's colour.
    expect([...mix.querySelectorAll("svg rect")].filter((r) => r.getAttribute("class")?.startsWith("fill-chart-"))).toHaveLength(80);
    // A run's hover names its run and the path it took; a screen reader is still read the runs in blocks.
    act(() => { mix.querySelectorAll("svg g")[36]!.dispatchEvent(new MouseEvent("pointerover", { bubbles: true })); });
    expect(mix.querySelector(".shadow-float")!.textContent).toBe("Run 37Handed back");
    expect(mix.querySelector(".sr-only")!.textContent).toContain("Execution mix in blocks of 5 runs. ");
    expect(mix.querySelector(".sr-only")!.textContent).toContain("Runs 21 to 25: by the agent 1, handed back 1, learned workflow 3");
  });
  it("draws the execution mix on the run axis: a column a block, a segment a path it took, the last 20 runs' share said as on a wide plot", () => {
    const host = draw(sample, true, 390);
    const mix = host.querySelector<HTMLElement>('[data-testid="execution-mix"]')!;
    expect(mix.textContent).toContain("Who finished each run, by 5");
    expect(mix.textContent).toContain("Last 20 runs: 100% by the learned workflow");
    const segments = [...mix.querySelectorAll("svg rect")].filter((r) => r.getAttribute("class")?.startsWith("fill-chart-"));
    // Runs 16 to 20 are all the agent's (the takeover is run 21, the bill's promoted run): one segment there.
    expect(segments).toHaveLength(20);
    expect(mix.querySelector(".sr-only")!.textContent).toContain("Runs 21 to 25: by the agent 1, handed back 1, learned workflow 3");
    act(() => { mix.querySelectorAll("svg g")[4]!.dispatchEvent(new MouseEvent("pointerover", { bubbles: true })); });
    expect(mix.querySelector(".shadow-float")!.textContent).toBe("Runs 21 to 25By the agent 1 (20%)Handed back 1 (20%)Learned workflow 3 (60%)");
  });
  it("draws a column a run up to 20 runs, each named as one run", () => {
    const runs = [...Array.from({ length: 4 }, (_, i) => run(i + 1, "agent", 0.002)), run(5, "handed_back", 0.003)];
    const mix = draw(series(runs, { before: { runs: 5, mean_usd: 0.002 } })).querySelector<HTMLElement>('[data-testid="execution-mix"]')!;
    expect(mix.textContent).toContain("Who finished each run");
    expect(mix.textContent).not.toContain(", by ");
    expect([...mix.querySelectorAll("svg rect")].filter((r) => r.getAttribute("class")?.startsWith("fill-chart-"))).toHaveLength(5);
    expect(mix.querySelector(".sr-only")!.textContent).toContain("Run 5: handed back 1");
  });
  it("leaves the times-cheaper figure out under 20 runs after the takeover, and says when it comes", () => {
    const runs = [...Array.from({ length: 10 }, (_, i) => run(i + 1, "agent", 1)), ...Array.from({ length: 5 }, (_, i) => run(i + 11, "workflow", 0.1))];
    const host = draw(series(runs, { takeover: { n: 11, run_id: "run_11" }, before: { runs: 10, mean_usd: 1 }, after: { runs: 5, mean_usd: 0.1 } }));
    expect(text(host)).not.toMatch(/\dx cheaper/);
    expect(text(host)).toContain("$1.00 a run before takeover, $0.100 all-in over 5 served runs after");
    expect(text(host)).toContain("5 served runs since the workflow took over: how many times cheaper it is shows after 20.");
  });
  // The after side is served runs only: with a takeover but no served run's cost known, the headline and the note say so
  // in words, never a figure.
  it("with no served run priced, says so in words, never a level after", () => {
    const runs = [...Array.from({ length: 10 }, (_, i) => run(i + 1, "agent", 1)), run(11, "workflow", null), ...Array.from({ length: 30 }, (_, i) => replayRun(`p${i}`, 11, 0.3))];
    const host = draw(series(runs, { takeover: { n: 11, run_id: "run_11" }, before: { runs: 10, mean_usd: 1 }, after: null, after_state: "cost_unknown", hand_backs: { ran: 1, back: 0, cut: 0 }, withheld: { unknown: 1, at_most: 0 } }));
    expect(text(host)).toContain("$1.00 a run before takeover, no served run's cost known yet");
    expect(text(host)).not.toMatch(/Served after takeover|all-in over/);
    const none = draw(series(runs.map((r) => (r.path === "workflow" ? { ...r, path: "replay" as const, total_usd: 0.3 } : r)), { before: { runs: 10, mean_usd: 1 } }));
    expect(text(none)).not.toMatch(/Served after takeover|all-in over|before takeover,/);
  });
  it("with a run's cost unknown or known only as at most, says why there is no times-cheaper figure, never 'after 20'", () => {
    const runs = [...Array.from({ length: 10 }, (_, i) => run(i + 1, "agent", i === 3 ? null : 1)), ...Array.from({ length: 25 }, (_, i) => run(i + 11, "workflow", 0.1))];
    const host = draw(series(runs, { takeover: { n: 11, run_id: "run_11" }, before: { runs: 9, mean_usd: 1 }, after: { runs: 25, mean_usd: 0.1 }, withheld: { unknown: 1, at_most: 2 } }));
    expect(text(host)).not.toMatch(/\dx cheaper|after 20/);
    expect(text(host)).toContain("1 run's cost unknown, 2 known only as at most: how many times cheaper shows once every run's cost is known.");
  });
  it("says what to do when no workflow has taken over: keep going with learning on, turn it on when off", () => {
    const runs = Array.from({ length: 6 }, (_, i) => run(i + 1, "agent", 0.8));
    const on = draw(series(runs, { before: { runs: 6, mean_usd: 0.8 } }));
    expect(text(on)).toContain("No learned workflow has finished a run alone yet.");
    act(() => root!.unmount()); document.body.innerHTML = "";
    const off = draw(series(runs, { before: { runs: 6, mean_usd: 0.8 } }), false);
    expect(text(off)).toContain(HOW);
  });
  it("draws no plot under two runs, and says what is needed", () => {
    const host = draw(series([]));
    expect(host.querySelector("svg[aria-hidden] path")).toBeNull();
    expect(text(host)).toContain("No run with a known cost yet.");
    expect(text(host)).toContain("run the same job about 20 times");
  });
  it("says how many runs were left out in the empty card too, when none has a known cost", () => {
    const host = draw({ ...series([]), total_runs: 3, unknown_cost_runs: 1, unknown_path_runs: 2 });
    expect(host.querySelector("svg[aria-hidden] path")).toBeNull();
    expect(text(host)).toContain("No run with a known cost yet.");
    expect(text(host)).toContain("2 runs' path and cost are not known: left out.");
    expect(text(host)).toContain("1 run's cost is not known: left out.");
  });
  it("draws the mix even when no run has a known cost: the chart says what is needed, the strip still shows who finished each run", () => {
    const host = draw(series([run(1, "agent", null), run(2, "workflow", null), run(3, "workflow", null)]));
    expect(text(host)).toContain("No run with a known cost yet.");
    expect(host.querySelector('[data-testid="execution-mix"]')).not.toBeNull();
  });
  it("says how many runs were left out in the empty card too, when none has a known cost", () => {
    const host = draw({ ...series([]), total_runs: 3, unknown_cost_runs: 1, unknown_path_runs: 2 });
    expect(host.querySelector("svg[aria-hidden] path")).toBeNull();
    expect(text(host)).toContain("No run with a known cost yet.");
    expect(text(host)).toContain("2 runs' path and cost are not known: left out.");
    expect(text(host)).toContain("1 run's cost is not known: left out.");
  });
  it("keeps the level after the takeover when the takeover is older than the runs read, without its marker", () => {
    const host = draw({ ...sample, runs: sample.runs.slice(40), total_runs: 80 });
    expect(text(host)).toContain("After $0.116");
    expect(text(host)).not.toContain("Workflow took over, run 21");
  });
  it("says a learned workflow that costs more than the agent by hand no longer runs first, with the two levels", () => {
    const host = draw({ ...sample, workflows: [{ workflow: "sort-invoice", digest: "0123456789abcdef", state: "needs_revision", reason: "over_line", served: { runs: 10, mean_usd: 0.95 }, by_hand: { runs: 19, mean_usd: 0.889921 }, unknown_cost_runs: 0 }] });
    expect(text(host)).toContain("sort-invoice no longer runs first: $0.950 a run to serve (audits and checks left out) over its newest 10 priced runs, at or over $0.890 a run by hand. The agent takes its runs; a new version runs first again.");
    act(() => root!.unmount()); document.body.innerHTML = "";
    expect(text(draw({ ...sample, workflows: [{ workflow: "sort-invoice", digest: "0123456789abcdef", state: "needs_revision", reason: "over_line", served: { runs: 10, mean_usd: 0.95 }, by_hand: { runs: 19, mean_usd: 0.889921 }, unknown_cost_runs: 2 }] }))).toContain("at or over $0.890 a run by hand. 2 runs of unknown cost left out. The agent takes its runs");
    act(() => root!.unmount()); document.body.innerHTML = "";
    expect(text(draw({ ...sample, workflows: [{ workflow: "sort-invoice", digest: "0123456789abcdef", state: "serving", reason: null, served: { runs: 10, mean_usd: 0.1 }, by_hand: { runs: 19, mean_usd: 0.889921 }, unknown_cost_runs: 0 }] }))).not.toContain("no longer runs first");
  });
  it("says a learned workflow with no by-hand cost to hold it to doesn't run first, with no by-hand price", () => {
    const host = draw({ ...sample, workflows: [{ workflow: "sort-invoice", digest: "0123456789abcdef", state: "needs_revision", reason: "no_by_hand_cost", served: { runs: 10, mean_usd: 0.4 }, by_hand: null, unknown_cost_runs: 0 }] });
    expect(text(host)).toContain("sort-invoice doesn't run first: no run by hand has a known cost to hold it to. The agent takes its runs; once one does and the workflow costs less, it runs first again.");
    expect(text(host)).not.toContain("a run by hand.");
    expect(text(host)).not.toContain("no longer runs first");
  });
  it("says only the latest runs are drawn when the server sent fewer than there are", () => {
    const host = draw({ ...sample, total_runs: 1200 });
    expect(text(host)).toContain("The latest 80 of 1,200 runs.");
  });
});

describe("CostPerRun", () => {
  it("reads the agent's series, and a failed read is a problem card with Try again", async () => {
    const asked: string[] = [];
    let fail = true;
    const v2 = { learningCost: async (id: string, limit?: number) => { asked.push(`${id} ${limit}`); if (fail) throw new ClientError(500, "internal", "boom"); return sample; } } as unknown as Client;
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => root!.render(createElement(CostPerRun, { v2, agentId: "invoice-sorter", on: true })));
    expect(host.querySelector("[role=alert]")!.textContent).toContain("The cost per run could not be read.");
    fail = false;
    await act(async () => { host.querySelector<HTMLButtonElement>("[role=alert] button")!.click(); });
    expect(asked).toEqual(["invoice-sorter 1000", "invoice-sorter 1000"]);
    expect(text(host)).toContain("Workflow took over, run 21");
  });
  it("shows nothing under the tab's empty state until two runs have a cost, then the chart", async () => {
    const empty: LearningCost = { agent: "a", runs: [], total_runs: 0, unknown_cost_runs: 0, unknown_path_runs: 0, summary: { takeover: null, before: null, after: null, after_state: "no_served_runs", times_cheaper: null, hand_backs: null, withheld: null, replay: null }, workflows: [], bill: EMPTY_BILL };
    for (const [answer, shown] of [[empty, false], [sample, true]] as const) {
      const v2 = { learningCost: async () => answer } as unknown as Client;
      const host = document.body.appendChild(document.createElement("div"));
      root = createRoot(host);
      await act(async () => root!.render(createElement(CostPerRun, { v2, agentId: "a", on: true, quiet: true })));
      expect(!!host.querySelector('[data-testid="cost-per-run"]'), `shown for ${answer.runs.length} runs`).toBe(shown);
      act(() => root!.unmount()); root = undefined; document.body.innerHTML = "";
    }
  });
});

describe("the loop on the cost chart", () => {
  const at = (n: number) => sample.runs.find((r) => r.n === n)!.started_at;
  const record = (over: Partial<Promotion>): Promotion => ({ workflow: "sort-invoice", digest: "a12596c0a12596c0", at: at(18), decided: "replaying", reason: "being checked on the inputs of the agent's own runs", ...over } as Promotion);
  const promotions = [
    record({}),
    record({ decided: "promote", at: at(21), check: { compile_after: 20, agree_min: 0.8, alone_min: 0.7, attempt: 1, n: 20, agreed: 17, alone: 18, of: [], outcomes: { answered: 18, handed_back: 2, failed: 0, skipped_write: 0 } } }),
  ];
  it("flags each promotion record on its run, lettered, with a key and a table", () => {
    const host = draw(sample, true, 900, promotions);
    expect([...host.querySelectorAll('[data-testid^="marker-"]:not([data-testid^="marker-key"]):not([data-testid="marker-table"])')].map((g) => g.getAttribute("data-testid"))).toEqual(["marker-revision", "marker-promote"]);
    expect(host.querySelector('[data-testid="marker-key-promote"]')?.textContent).toBe("PPromoted 1");
    const rows = [...host.querySelectorAll('[data-testid="marker-table"] tbody tr')].map((r) => r.textContent);
    expect(rows[1]).toContain("21P Promotedsort-invoicea12596cChecked on 20 inputs of the agent's own runs: 18 answered alone (90%, 70% needed), 17 of those said what the agent said (94%, 80% needed; compared the whole answer), 2 handed back");
    expect(text(host)).toContain("Markers: New revision · run 18");
  });
  it("draws the takeover and its promotion as one line: both on the left edge of the takeover run's slot, as the mix does", () => {
    // The takeover is the bill's promoted run (21 here): its line and the P flag's line are one, never half a run apart.
    const host = draw(sample, true, 900, promotions);
    const xOf = (d: string | null | undefined) => Number(/^M([\d.]+),/.exec(d ?? "")?.[1]);
    const takeover = xOf(host.querySelector('[data-testid="takeover"] path')?.getAttribute("d"));
    const promote = xOf(host.querySelector('[data-testid="marker-promote"] path')?.getAttribute("d"));
    expect(Number.isFinite(takeover)).toBe(true);
    expect(Math.abs(takeover - promote)).toBeLessThan(0.11);
    // Left of run 21's own dot, never on it.
    const dots = [...host.querySelectorAll<SVGCircleElement>("svg[aria-hidden] circle[r='3']")].map((c) => Number(c.getAttribute("cx")));
    const run21 = dots[sample.runs.filter((r) => r.total_usd !== null && r.path !== "replay").findIndex((r) => r.n === 21)]!;
    expect(takeover).toBeLessThan(run21);
  });
  it("draws no marker lane without records", () => {
    const host = draw(sample);
    expect(host.querySelector('[data-testid="marker-promote"]')).toBeNull();
    expect(host.querySelector('[data-testid="marker-table"]')).toBeNull();
  });
  it("draws a replay run as a hollow ring out of the mean, and counts the unknown runs", () => {
    const runs = [run(1, "agent", 1), run(2, "agent", 1), replayRun("p1", 2, 9), run(3, "workflow", 0.1), run(4, "agent", null)];
    const host = draw({ ...series(runs), unknown_path_runs: 2 });
    expect(host.querySelectorAll("circle.fill-none.stroke-muted-foreground")).toHaveLength(1);
    expect(text(host)).toContain("replay runs (hollow) left out");
    expect(text(host)).toContain("3 runs unknown");
    const path = host.querySelector("svg path.stroke-foreground[fill='none']")?.getAttribute("d") ?? "";
    expect(path.split(/[ML]/).filter(Boolean)).toHaveLength(3);
  });
});

// The tab tells one story (tab polish): one run numbering (the jobs, as the bill counts them), each row's revision the
// workflow's that served it, an audited row marked, and the captions in the words S3c ships.
describe("one story on the cost chart", () => {
  const runs = [run(1, "agent", 1), run(2, "agent", 1), replayRun("p1", 2, 0.3), replayRun("p2", 2, 0.3), run(3, "workflow", 0.1), { ...run(4, "workflow", 0.5), audited: true, learning_usd: 0.4 }, run(5, "handed_back", 0.6)];
  const data = () => series(runs, { takeover: { n: 3, run_id: "run_3" }, before: { runs: 2, mean_usd: 1 }, after: { runs: 3, mean_usd: 0.4 } });
  it("numbers the jobs only: a replay's row has no run number, the axis ticks only jobs, and the takeover is the job the bill names", () => {
    const host = draw(data());
    const cells = [...host.querySelectorAll("details tbody tr")].map((r) => r.querySelector("td")!.textContent);
    expect(cells).toEqual(["1", "2", "-", "-", "3", "4", "5"]);
    expect(text(host)).toContain("Workflow took over, run 3");
    const ticks = [...host.querySelectorAll("svg[aria-hidden] > text")].map((t) => t.textContent).filter((t) => /^\d+$/.test(t ?? ""));
    expect(ticks.every((t) => Number(t) >= 1 && Number(t) <= 5)).toBe(true);
    // Each replay ring sits between job 2 and job 3, on no job's own place.
    const xs = (sel: string) => [...host.querySelectorAll<SVGCircleElement>(sel)].map((c) => Number(c.getAttribute("cx")));
    const jobs = xs("svg[aria-hidden] circle[r='3']");
    for (const x of xs("circle.fill-none.stroke-muted-foreground")) { expect(x).toBeGreaterThan(jobs[1]!); expect(x).toBeLessThan(jobs[2]!); }
    expect(host.querySelector('[data-testid="execution-mix"] .sr-only')!.textContent).not.toMatch(/replay/);
  });
  it("names the workflow revision that served each row, never the learning folder's commit, and marks an audited row", () => {
    const host = draw(data());
    const header = [...host.querySelectorAll("details thead th")].map((h) => h.textContent);
    expect(header).toContain("Revision");
    const rows = [...host.querySelectorAll("details tbody tr")];
    expect(rows[4]!.textContent).toContain("ddddddd");
    expect(rows[0]!.textContent).not.toContain("ddddddd");
    expect(rows[5]!.querySelector('[data-testid="audited"]')?.textContent).toBe("audited");
    expect(rows.filter((r) => r.querySelector('[data-testid="audited"]'))).toHaveLength(1);
  });
  it("says what learning spent in the words S3c ships: the compile turn and the audit's shadow run, never a look-back or a grade", () => {
    const host = draw(data());
    expect(text(host)).toContain("its compile turn and its audit's shadow run");
    expect(text(host)).not.toMatch(/look-back|the grade/);
  });
});


it.each(["native", "sdk"] as const)("%s cost guidance reports evidence without promising workflow takeover", execution => {
  for (const runs of [[], [run(1, "agent", 1), run(2, "agent", 0.5)]]) {
    const data = series(runs), host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(CostChart, { data, on: true, width: 900, execution })));
    expect(text(host)).toContain(execution === "native" ? "Native run costs" : "SDK run costs");
    expect(text(host)).not.toContain("takes the job over");
    expect(text(host)).not.toContain("Keep running the same job: once one does");
    if (runs.length) expect(host.querySelectorAll('tbody tr').length).toBe(2);
    act(() => root!.unmount()); root = undefined; host.remove();
  }
});
