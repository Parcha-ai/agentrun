import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WrappedPage } from "./WrappedPage";
import { noCards, WRAPPED_CARDS, type CardRenderer } from "@/lib/wrappedCards";
import { route } from "@/App";
import { ClientError, type Client } from "@/lib/client";
import type { Wrapped } from "@/lib/v2";

// Wrapped over GET /v2/wrapped: the year's five plain sections from the numbers the server counted, an empty year said
// in a sentence, a server that refuses (it is not this machine's) said as a problem, and the year buttons going to the
// address of the year beside.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => { act(() => root?.unmount()); root = undefined; document.body.innerHTML = ""; });

const YEAR: Wrapped = {
  year: 2025, sessions: 12, turns: 40, requests: 300, tokens: { input: 1_000_000, output: 200_000, cache_read: 5_000_000, cache_write: 100_000 },
  cost_usd: 42.5, unpriced_requests: 3, tokens_unknown_requests: 0, time_unknown_requests: 0, unread_files: 0, cache: null, secrets: null,
  days: [{ day: "2025-03-02", requests: 100, tokens: 4_000_000 }, { day: "2025-03-03", requests: 200, tokens: 2_300_000 }],
  hours: Array.from({ length: 24 }, (_, h) => (h === 14 ? 120 : h === 9 ? 80 : 4)), weekdays: [0, 200, 100, 0, 0, 0, 0], active_ms: 7_200_000,
  harnesses: [{ harness: "claude-agent", sessions: 10, requests: 250, tokens: 6_000_000, tokens_unknown_requests: 0, sources: ["claude-code"] }, { harness: "pi", sessions: 2, requests: 50, tokens: 300_000, tokens_unknown_requests: 0, sources: ["gemini", "pi"] }],
  models: [{ model: "anthropic/claude-sonnet", requests: 250, tokens: 6_000_000, cost_usd: 40, unpriced_requests: 3, tokens_unknown_requests: 0 }, { model: "openai/gpt", requests: 50, tokens: 300_000, cost_usd: 2.5, unpriced_requests: 0, tokens_unknown_requests: 0 }],
  sources: [{ source: "claude-code", sessions: 10, requests: 250 }, { source: "codex", sessions: 2, requests: 50 }],
  imported: [{ source: "claude-code", runs: 7 }, { source: "gemini", runs: 4 }],
};

/** A year of Cursor alone: its chats record no tokens and name no model it can price. */
const CURSOR_YEAR: Wrapped = { ...YEAR, sessions: 1, turns: 2, requests: 3, tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 }, tokens_unknown_requests: 3, time_unknown_requests: 3, cost_usd: 0, unpriced_requests: 3,
  days: [{ day: "2025-07-10", requests: 3, tokens: 0 }], hours: Array.from({ length: 24 }, (_, h) => (h === 4 ? 3 : 0)), weekdays: [0, 0, 0, 0, 0, 3, 0], active_ms: 0,
  harnesses: [{ harness: "cursor", sessions: 1, requests: 3, tokens: 0, tokens_unknown_requests: 3, sources: ["cursor"] }],
  models: [{ model: "unknown", requests: 3, tokens: 0, cost_usd: 0, unpriced_requests: 3, tokens_unknown_requests: 3 }],
  sources: [{ source: "cursor", sessions: 1, requests: 3 }], imported: [{ source: "cursor", runs: 1 }] };

async function mount(wrapped: () => Promise<Wrapped>, go = vi.fn(), year?: number, cards?: CardRenderer) {
  const v2 = { wrapped: vi.fn(wrapped) } as unknown as Client;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => { root!.render(createElement(WrappedPage, { v2, year, go, cards })); });
  return { go, v2 };
}

describe("WrappedPage", () => {
  it("asks for its year and shows each section from the server's numbers", async () => {
    const { v2 } = await mount(async () => YEAR, vi.fn(), 2025);
    expect((v2.wrapped as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toBe(2025);
    const text = document.body.textContent ?? "";
    expect(text).toContain("Wrapped 2025");
    expect(text).toContain("6.3M tokens");
    expect(text).toContain("12 sessions · 40 prompts · 300 model requests · $42.50 + 3 requests with no known price");
    expect(text).toContain("Busiest day: 2025-03-02");
    for (const name of ["Your year in tokens", "Harnesses and models", "When you work", "Imported"]) expect(text).toContain(name);
    // A harness by the name the console gives it, not its id.
    expect(text).toContain("Claude");
    expect(text).not.toContain("claude-agent");
    expect(text).toContain("anthropic/claude-sonnet");
    expect(text).toContain("2.0 h at work");
    expect(document.querySelectorAll('[aria-label="Requests by hour of the day"] > li')).toHaveLength(24);
    expect(document.querySelectorAll('[aria-label="Requests by day of the week"] > li')).toHaveLength(7);
  });

  it("gives each chart's counts as text a screen reader reads, and hides the bars from it", async () => {
    await mount(async () => YEAR, vi.fn(), 2025);
    const hours = document.querySelector('ul.sr-only[aria-label="Requests by hour of the day"]');
    expect(hours?.children[14]?.textContent).toBe("14:00: 120");
    expect(document.querySelector('ul.sr-only[aria-label="Tokens by month"]')?.children[2]?.textContent).toBe("Mar: 6,300,000");
    expect(document.querySelector('[role="img"]')).toBeNull();
    expect(document.querySelectorAll('[aria-hidden="true"][class*="items-end"]').length).toBe(3);
  });

  it("says a model's cost counts priced requests only on the model with unpriced requests, and no price at all on one with none priced", async () => {
    const models = { ...YEAR, models: [...YEAR.models, { model: "fx/unlisted", requests: 4, tokens: 1_000, cost_usd: 0, unpriced_requests: 4, tokens_unknown_requests: 0 }] };
    await mount(async () => models, vi.fn(), 2025);
    const row = (model: string) => [...document.querySelectorAll('[aria-label="Models"] > li')].find((li) => li.textContent?.includes(model))!.textContent;
    expect(row("anthropic/claude-sonnet")).toContain("$40.00 priced only");
    expect(row("openai/gpt")).toContain("$2.50");
    expect(row("openai/gpt")).not.toContain("priced only");
    expect(row("fx/unlisted")).toContain("no known price");
    expect(row("fx/unlisted")).not.toContain("$0.00");
  });

  it("says a Cursor-only year's tokens as not recorded, never 0, by Cursor's name, and its price as unknown, never $0", async () => {
    await mount(async () => CURSOR_YEAR, vi.fn(), 2025);
    const text = document.body.textContent ?? "";
    expect(text).toContain("Tokens not recorded");
    expect(text).toContain("Cursor doesn't record tokens");
    expect(text).not.toMatch(/(^|[^\d.])0 tokens/);
    expect(text).not.toContain("0 in · 0 out");
    expect(text).toContain("1 session · 2 prompts · 3 model requests · no known price");
    expect(text).not.toContain("$0.0");
    expect(text).toContain("Busiest day: 2025-07-10, 3 requests across 1 day at work.");
    const row = (list: string) => document.querySelector(`[aria-label="${list}"] > li`)?.textContent ?? "";
    expect(row("Harnesses")).toContain("Cursor");
    expect(row("Harnesses")).toContain("tokens not recorded · 1 session");
    expect(row("Models")).toContain("tokens not recorded · no known price");
    expect(text).toContain("Time at work not recorded: these sessions keep no time for each request.");
    expect(text).not.toContain("0.0 h at work");
  });

  it("reads a count of one in the singular, and zero and larger counts in the plural", async () => {
    const one: Wrapped = {
      ...CURSOR_YEAR,
      sessions: 1, turns: 1, requests: 1, tokens_unknown_requests: 1, time_unknown_requests: 1, unpriced_requests: 1,
      days: [{ day: "2025-07-10", requests: 1, tokens: 0 }],
      harnesses: [{ harness: "cursor", sessions: 1, requests: 1, tokens: 0, tokens_unknown_requests: 1, sources: ["cursor"] }],
      models: [{ model: "unknown", requests: 1, tokens: 0, cost_usd: 0, unpriced_requests: 1, tokens_unknown_requests: 1 }],
      sources: [{ source: "cursor", sessions: 1, requests: 1 }],
      imported: [{ source: "cursor", runs: 1 }],
    };
    await mount(async () => one, vi.fn(), 2025);
    const text = document.body.textContent ?? "";
    expect(text).toContain("1 session · 1 prompt · 1 model request · no known price");
    expect(text).toContain("Busiest day: 2025-07-10, 1 request across 1 day at work.");
    const harnessRow = document.querySelector('[aria-label="Harnesses"] > li')?.textContent ?? "";
    expect(harnessRow).toContain("tokens not recorded · 1 session");
    expect(harnessRow).toContain("cursor: 1 run");
    expect(text).toContain("cursor: 1 session read");
    for (const bad of ["1 sessions", "1 prompts", "1 requests", "1 days", "1 runs"]) expect(text).not.toContain(bad);

    act(() => root?.unmount());
    document.body.innerHTML = "";
    await mount(async () => ({ ...YEAR, turns: 0, unpriced_requests: 1, tokens_unknown_requests: 1, time_unknown_requests: 1, sources: [{ source: "codex", sessions: 0, requests: 0 }] }), vi.fn(), 2025);
    const mixed = document.body.textContent ?? "";
    expect(mixed).toContain("12 sessions · 0 prompts · 300 model requests · $42.50 + 1 request with no known price");
    expect(mixed).toContain("+ 1 request with no recorded tokens");
    expect(mixed).toContain("2.0 h at work, + 1 request with no recorded time, in this machine's time zone.");
    expect(mixed).toContain("codex: 0 sessions read");
  });

  it("says a year with some requests of unknown time beside the time at work it knows", async () => {
    await mount(async () => ({ ...YEAR, time_unknown_requests: 4 }), vi.fn(), 2025);
    const text = document.body.textContent ?? "";
    expect(text).toContain("2.0 h at work, + 4 requests with no recorded time, in this machine's time zone.");
    expect(text).not.toContain("Time at work not recorded");
  });

  it("says a year with some requests of unknown tokens beside the tokens it knows", async () => {
    await mount(async () => ({ ...YEAR, tokens_unknown_requests: 4 }), vi.fn(), 2025);
    const text = document.body.textContent ?? "";
    expect(text).toContain("6.3M tokens");
    expect(text).toContain("+ 4 requests with no recorded tokens");
    expect(text).not.toContain("doesn't record tokens");
  });

  it("says a harness that records tokens recorded none this year, never that it doesn't record them", async () => {
    // Only aborted pi requests this year: pi records tokens, these requests have none.
    const piYear: Wrapped = { ...CURSOR_YEAR, harnesses: [{ harness: "pi", sessions: 1, requests: 3, tokens: 0, tokens_unknown_requests: 3, sources: ["pi"] }], sources: [{ source: "pi", sessions: 1, requests: 3 }], imported: [] };
    await mount(async () => piYear, vi.fn(), 2025);
    const text = document.body.textContent ?? "";
    expect(text).toContain("Tokens not recorded");
    expect(text).not.toContain("doesn't record tokens");
    expect(text).toContain("No tokens were recorded for Pi's requests this year, so they count here without them.");
  });

  it("lists a source that is only imported (its session files are gone), also in a year with no requests", async () => {
    await mount(async () => ({ ...YEAR, sources: [], imported: [{ source: "codex", runs: 3 }] }), vi.fn(), 2025);
    expect(document.body.textContent).toContain("codex: no session files read in this year");
    expect(document.querySelector('a[href="#/runs?source=codex"]')?.textContent).toBe("3 imported as runs");
    document.body.innerHTML = "";
    await mount(async () => ({ ...YEAR, requests: 0, sources: [], imported: [{ source: "codex", runs: 3 }] }), vi.fn(), 2024);
    expect(document.body.textContent).toContain("No coding agent sessions under this machine's home in 2024.");
    expect(document.querySelector('a[href="#/runs?source=codex"]')).not.toBeNull();
  });

  it("links a source's imported runs to the runs list of that source, and says when none are imported", async () => {
    await mount(async () => YEAR);
    const link = document.querySelector<HTMLAnchorElement>('[aria-labelledby="w-imported"] a[href="#/runs?source=claude-code"]');
    expect(link?.textContent).toBe("7 imported as runs");
    expect(document.body.textContent).toContain("codex: 2 sessions read");
    expect(document.body.textContent).toContain("none imported as runs yet");
  });

  it("warns when session files could not be read, beside the totals and in an empty year, and says nothing when none failed", async () => {
    await mount(async () => ({ ...YEAR, unread_files: 2 }), vi.fn(), 2025);
    expect(document.querySelector('[data-unread]')?.textContent).toBe("2 session files could not be read, so these numbers may be incomplete.");
    expect(document.body.textContent).toContain("6.3M tokens");
    document.body.innerHTML = "";
    await mount(async () => ({ ...YEAR, requests: 0, unread_files: 1 }), vi.fn(), 2024);
    expect(document.querySelector('[data-unread]')?.textContent).toBe("1 session file could not be read, so these numbers may be incomplete.");
    expect(document.body.textContent).toContain("No readable coding agent sessions");
    document.body.innerHTML = "";
    await mount(async () => YEAR, vi.fn(), 2025);
    expect(document.querySelector('[data-unread]')).toBeNull();
  });

  it("links each harness's numbers to the runs of every source behind it: one source, several, and a source with no imported runs", async () => {
    await mount(async () => YEAR);
    const row = (harness: string) => [...document.querySelectorAll('[aria-label="Harnesses"] > li')].find((li) => li.textContent?.includes(harness))!;
    const hrefs = (harness: string) => [...row(harness).querySelectorAll("a")].map((a) => a.getAttribute("href"));
    expect(hrefs("Claude")).toEqual(["#/runs?source=claude-code"]);
    expect(row("Claude").textContent).toContain("claude-code: 7 runs");
    expect(hrefs("Pi")).toEqual(["#/runs?source=gemini"]);
    expect(row("Pi").textContent).toContain("gemini: 4 runs");
    expect(row("Pi").textContent).toContain("pi: not imported yet");
    expect(row("Pi").textContent).toContain("agentrun-serve import");
  });

  it("keeps the totals, models, days and hours as plain numbers: no link to a filter that does not exist", async () => {
    await mount(async () => YEAR);
    const hrefs = [...document.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    expect(hrefs.every((h) => h?.startsWith("#/runs?source="))).toBe(true);
    expect(document.querySelectorAll('[aria-label="Models"] a')).toHaveLength(0);
  });

  it("registers the nine cards in the prototype's order, each with the body fields it reads and what it waits on", () => {
    expect(WRAPPED_CARDS.map((c) => c.id)).toEqual(["cover", "split", "hours", "cache", "laptop", "leak", "type", "summary", "launch"]);
    const by = Object.fromEntries(WRAPPED_CARDS.map((c) => [c.id, c]));
    for (const c of WRAPPED_CARDS) expect(c.waits).toContain("race-card-renderer");
    for (const id of ["laptop", "type"]) expect(by[id]!.waits).toContain("derived");
    expect(WRAPPED_CARDS.filter((c) => c.waits.includes("derived")).map((c) => c.id)).toEqual(["laptop", "type"]);
    expect(by.leak!.waits).toEqual(expect.arrayContaining(["race-card-renderer", "secret-count", "opt-in"]));
    expect(WRAPPED_CARDS.filter((c) => c.waits.includes("opt-in")).map((c) => c.id)).toEqual(["leak"]);
    expect(by.leak!.reads).toEqual(["year", "secrets"]);
    expect(by.launch!.waits).toEqual(expect.arrayContaining(["race-card-renderer", "benchmark"]));
    expect(by.cover!.reads).toEqual(expect.arrayContaining(["tokens", "days"]));
    expect(by.hours!.reads).toEqual(expect.arrayContaining(["hours", "weekdays", "active_ms"]));
    const known = Object.keys(YEAR);
    for (const c of WRAPPED_CARDS) for (const f of c.reads) expect(known).toContain(f);
  });

  it("draws the cover, split, hours and summary cards as images by default, and none of the cards that wait on more", async () => {
    await mount(async () => YEAR, vi.fn(), 2025);
    const alts = [...document.querySelectorAll("[data-cards] img")].map((img) => img.getAttribute("alt") ?? "");
    expect(alts.map((alt) => alt.split(". ")[1])).toEqual(["Your 2025 in agents", "Where your tokens went", "When your agents work", "2025 in agents"]);
    for (const img of document.querySelectorAll("[data-cards] img")) expect(img.getAttribute("src")?.startsWith("data:image/svg+xml;")).toBe(true);
  });

  it("keeps the leak receipt off until the user turns it on, and offers it only for a year whose keys were counted", async () => {
    await mount(async () => YEAR, vi.fn(), 2025);
    expect(document.querySelector("[data-leak-opt-in]"), "no count, no offer").toBeNull();
    act(() => root?.unmount());
    document.body.innerHTML = "";
    await mount(async () => ({ ...YEAR, secrets: { runs: 9, runs_holding: 2, removed: 3 } }), vi.fn(), 2025);
    const box = document.querySelector<HTMLInputElement>("[data-leak-opt-in] input[type=checkbox]")!;
    expect(box.checked).toBe(false);
    expect(document.querySelector("[data-leak-opt-in]")?.textContent).toContain("Show the leak receipt");
    const titles = () => [...document.querySelectorAll("[data-cards] img")].map((img) => (img.getAttribute("alt") ?? "").split(". ")[1]);
    expect(titles()).not.toContain("Your leak receipt");
    await act(async () => { box.click(); });
    expect(titles()).toEqual(["Your 2025 in agents", "Where your tokens went", "When your agents work", "Your leak receipt", "2025 in agents"]);
    await act(async () => { box.click(); });
    expect(titles()).not.toContain("Your leak receipt");
  });

  it("shows the cards the store keeps for a year whose session files are gone: the cache card, and the leak receipt offered", async () => {
    const gone: Wrapped = {
      ...YEAR, sessions: 0, turns: 0, requests: 0, tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 }, cost_usd: 0, unpriced_requests: 0,
      days: [], hours: new Array(24).fill(0), weekdays: new Array(7).fill(0), active_ms: 0, harnesses: [], models: [], sources: [],
      cache: { runs: 6, hit_rate: 0.88, breaks: { model: 2, idle: 30, compaction: 5, edited: 0, sidechain: 0, unknown: 3 }, extra_cost_usd: { model: 0.5, idle: 12.25, compaction: 1.5, edited: 0, sidechain: 0, unknown: 0.75 }, unpriced_breaks: 0 },
      secrets: { runs: 9, runs_holding: 2, removed: 3 },
    };
    await mount(async () => gone, vi.fn(), 2025);
    expect(document.querySelector("[role=status]")?.textContent).toContain("No coding agent sessions under this machine's home in 2025.");
    const titles = () => [...document.querySelectorAll("[data-cards] img")].map((img) => (img.getAttribute("alt") ?? "").split(". ")[1]);
    expect(titles()).toEqual(["How your cache held"]);
    const box = document.querySelector<HTMLInputElement>("[data-leak-opt-in] input[type=checkbox]")!;
    expect(box.checked).toBe(false);
    await act(async () => { box.click(); });
    expect(titles()).toEqual(["How your cache held", "Your leak receipt"]);
    act(() => root?.unmount());
    document.body.innerHTML = "";
    await mount(async () => ({ ...gone, cache: null, secrets: null }), vi.fn(), 2025);
    expect(document.querySelector("[data-cards]"), "nothing kept: no cards").toBeNull();
  });

  it("asks again for the leak receipt in each year: turned on for one year, it is off when the page moves to another", async () => {
    const counted = (year: number) => ({ ...YEAR, year, secrets: { runs: 9, runs_holding: 2, removed: 3 } });
    const { v2, go } = await mount(async () => counted(2025), vi.fn(), 2025);
    (v2.wrapped as ReturnType<typeof vi.fn>).mockImplementation(async (year: number) => counted(year));
    await act(async () => { document.querySelector<HTMLInputElement>("[data-leak-opt-in] input[type=checkbox]")!.click(); });
    const titles = () => [...document.querySelectorAll("[data-cards] img")].map((img) => (img.getAttribute("alt") ?? "").split(". ")[1]);
    expect(titles()).toContain("Your leak receipt");
    await act(async () => { root!.render(createElement(WrappedPage, { v2, year: 2024, go })); });
    expect(document.body.textContent).toContain("Wrapped 2024");
    expect(document.querySelector<HTMLInputElement>("[data-leak-opt-in] input[type=checkbox]")?.checked).toBe(false);
    expect(titles()).not.toContain("Your leak receipt");
  });

  it("shows no cards section, and no empty box, when the renderer draws none or the year has no sessions", async () => {
    await mount(async () => YEAR, vi.fn(), 2025, noCards);
    expect(document.querySelector("[data-cards]")).toBeNull();
    expect(document.body.textContent).not.toContain("Cards");
    document.body.innerHTML = "";
    await mount(async () => ({ ...YEAR, sessions: 0 }), vi.fn(), 2025);
    expect(document.body.textContent).toContain("6.3M tokens");
    expect(document.querySelector("[data-cards]")).toBeNull();
  });

  it("calls an injected renderer for each of the nine cards, in order, with the body, and shows what it returns", async () => {
    const seen: string[] = [];
    const bodies: Wrapped[] = [];
    const optIns: boolean[] = [];
    const cards: CardRenderer = (card, data, optIn) => { seen.push(card.id); bodies.push(data); optIns.push(optIn); return card.id === "cover" || card.id === "launch" ? createElement("p", { key: card.id, "data-fake": card.id }, `fake ${card.id}`) : null; };
    await mount(async () => YEAR, vi.fn(), 2025, cards);
    // Each render asks for the nine, in order (React may render the page more than once; the count is not the contract).
    const nine = ["cover", "split", "hours", "cache", "laptop", "leak", "type", "summary", "launch"];
    expect(seen.length > 0 && seen.length % nine.length === 0, String(seen.length)).toBe(true);
    for (let at = 0; at < seen.length; at += nine.length) expect(seen.slice(at, at + nine.length)).toEqual(nine);
    expect(bodies.every((b) => b.year === 2025 && b.requests === 300)).toBe(true);
    expect(optIns.every((on) => on === false), "the opt-in cards off by default").toBe(true);
    expect([...document.querySelectorAll("[data-cards] [data-fake]")].map((e) => e.textContent)).toEqual(["fake cover", "fake launch"]);
  });

  it("says a year with no sessions in a sentence", async () => {
    await mount(async () => ({ ...YEAR, requests: 0 }), vi.fn(), 2024);
    expect(document.querySelector('[role="status"]')?.textContent).toContain("No coding agent sessions under this machine's home in 2024.");
  });

  it("shows a refusal with the server's own reasons as the why, and a next step that fits Wrapped", async () => {
    let calls = 0;
    const said = "wrapped reads this machine's own session files, so only one owner's server on their own machine, reached by a loopback name, answers it. This one takes more than one API token.";
    await mount(async () => { calls += 1; throw new ClientError(403, "forbidden", said); });
    const alert = document.querySelector('[role="alert"]')?.textContent ?? "";
    expect(alert).toContain("Your year could not be read");
    expect(alert).toContain("This one takes more than one API token.");
    expect(alert).not.toContain("Sign in as the server's owner");
    expect(calls).toBe(1);
  });

  it("keeps reading through a 503 (a long home): the skeleton stays and it asks again after the server's wait, then shows the year", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const busy = () => Object.assign(new ClientError(503, "unavailable", "still being read", true), { retryAfterMs: 5_000 });
      await mount(async () => { calls += 1; if (calls < 3) throw busy(); return YEAR; }, vi.fn(), 2025);
      expect(document.querySelector('[role="alert"]')).toBeNull();
      expect(document.body.textContent).toContain("Reading your year");
      await act(async () => { await vi.advanceTimersByTimeAsync(4_999); });
      expect(calls).toBe(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(calls).toBe(2);
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      expect(calls).toBe(3);
      expect(document.body.textContent).toContain("6.3M tokens");
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks again after a retryable 429 (its caller has as many reads under way as it takes), and shows the year", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const shed = () => Object.assign(new ClientError(429, "rate_limited", "this caller has as many reads under way as it takes", true), { retryAfterMs: 1_000 });
      await mount(async () => { calls += 1; if (calls < 2) throw shed(); return YEAR; }, vi.fn(), 2025);
      expect(document.querySelector('[role="alert"]')).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(calls).toBe(2);
      expect(document.body.textContent).toContain("6.3M tokens");
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops asking again once the page is gone", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      await mount(async () => { calls += 1; throw Object.assign(new ClientError(503, "unavailable", "still being read", true), { retryAfterMs: 5_000 }); }, vi.fn(), 2025);
      act(() => root?.unmount());
      root = undefined;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(calls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("goes to the year before, and not past this year", async () => {
    const now = new Date().getFullYear();
    const { go } = await mount(async () => YEAR);
    const button = (name: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === name)!;
    expect(button("Next year").disabled).toBe(true);
    await act(async () => { button("Previous year").click(); });
    expect(go).toHaveBeenCalledWith(`#/wrapped?year=${now - 1}`);
  });

  it("is the address #/wrapped, with a four-digit year when it names one", () => {
    expect(route("#/wrapped")).toEqual({ section: "wrapped" });
    expect(route("#/wrapped?year=2025")).toEqual({ section: "wrapped", year: 2025 });
    expect(route("#/wrapped?year=25")).toEqual({ section: "wrapped" });
  });
});
