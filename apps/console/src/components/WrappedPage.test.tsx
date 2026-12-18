import { deriveWrappedSummary, type WrappedSummaryCounts, type WrappedSharePayload } from "@parcha/agentrun-wrapped";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { route } from "@/App";
import { ClientError, type Client } from "@/lib/client";
import type { Wrapped } from "@/lib/v2";
import { wrappedVariant, type WrappedCardRenderer, type WrappedStoryCardRenderer } from "@/lib/wrappedShare";
import { WrappedPage } from "./WrappedPage";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot> | undefined;
const memory = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
  getItem: (key: string) => memory.get(key) ?? null,
  setItem: (key: string, value: string) => { memory.set(key, value); },
  clear: () => memory.clear(),
  key: (index: number) => [...memory.keys()][index] ?? null,
  get length() { return memory.size; },
  removeItem: (key: string) => { memory.delete(key); },
} satisfies Storage });
const shareDescriptor = Object.getOwnPropertyDescriptor(navigator, "share");
const canShareDescriptor = Object.getOwnPropertyDescriptor(navigator, "canShare");

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  localStorage.clear();
  vi.useRealTimers();
  if (shareDescriptor) Object.defineProperty(navigator, "share", shareDescriptor); else delete (navigator as { share?: unknown }).share;
  if (canShareDescriptor) Object.defineProperty(navigator, "canShare", canShareDescriptor); else delete (navigator as { canShare?: unknown }).canShare;
});

const counts: WrappedSummaryCounts = {
  surface: "local",
  year: 2025,
  timezone: "America/Los_Angeles",
  cutoff: "2025-12-17T20:00:00.000Z",
  session_unit: "sessions",
  qualifying_sessions: 12,
  requests: 300,
  tokens: 6_300_000,
  days: [
    { day: "2025-03-02", requests: 100 },
    { day: "2025-03-03", requests: 200 },
    { day: "2025-04-03", requests: 10 },
    { day: "2025-05-03", requests: 10 },
    { day: "2025-06-03", requests: 10 },
  ],
  months: [
    { month: "2025-03", qualifying_sessions: 8, requests: 300, active_days: 2 },
    { month: "2025-04", qualifying_sessions: 1, requests: 10, active_days: 1 },
    { month: "2025-05", qualifying_sessions: 1, requests: 10, active_days: 1 },
    { month: "2025-06", qualifying_sessions: 2, requests: 10, active_days: 1 },
  ],
  harnesses: [{ harness: "claude-agent", qualifying_sessions: 7 }, { harness: "codex", qualifying_sessions: 5 }],
  sources: [
    { source: "claude-code", harness: "claude-agent", status: "read", qualifying_sessions: 7, requests: 200, unread_files: 0, first_day: "2025-03-02", last_day: "2025-06-03" },
    { source: "codex", harness: "codex", status: "partial", qualifying_sessions: 5, requests: 100, unread_files: 1, first_day: "2025-03-03", last_day: "2025-05-03" },
  ],
  requests_by_local_hour: Array.from({ length: 24 }, (_, hour) => hour === 14 ? 300 : 0),
  requests_by_local_weekday: [0, 200, 100, 0, 0, 0, 0],
  untimed_requests: 0,
  total_prompts: 150,
  total_requests: 300,
  session_prompt_buckets: { zero: 0, one: 2, two: 2, three: 2, four: 2, five: 2, six: 2, seven_plus: 0 },
  session_active_minute_buckets: { under_15: 3, from_15_to_59: 5, from_60_to_239: 4, from_240: 0 },
};

const year = (summary: Wrapped["summary"] = deriveWrappedSummary(counts) as Wrapped["summary"]): Wrapped => ({
  summary,
  year: 2025,
  sessions: 12,
  turns: 40,
  requests: 300,
  tokens: { input: 1_000_000, output: 200_000, cache_read: 5_000_000, cache_write: 100_000 },
  cost_usd: 42.5,
  unpriced_requests: 3,
  tokens_unknown_requests: 0,
  time_unknown_requests: 0,
  unread_files: 1,
  cache: { runs: 10, hit_rate: 0.8, breaks: { model: 0, idle: 0, compaction: 0, edited: 0, sidechain: 0, unknown: 0 }, extra_cost_usd: { model: 0, idle: 0, compaction: 0, edited: 0, sidechain: 0, unknown: 0 }, unpriced_breaks: 0 },
  secrets: null,
  days: [{ day: "2025-03-02", requests: 100, tokens: 4_000_000 }, { day: "2025-03-03", requests: 200, tokens: 2_300_000 }],
  hours: Array.from({ length: 24 }, (_, hour) => hour === 14 ? 120 : 0),
  weekdays: [0, 200, 100, 0, 0, 0, 0],
  active_ms: 7_200_000,
  harnesses: [{ harness: "claude-agent", sessions: 7, requests: 200, tokens: 4_000_000, tokens_unknown_requests: 0, sources: ["claude-code"] }, { harness: "codex", sessions: 5, requests: 100, tokens: 2_300_000, tokens_unknown_requests: 0, sources: ["codex"] }],
  models: [{ model: "anthropic/claude-sonnet", requests: 200, tokens: 4_000_000, cost_usd: 30, unpriced_requests: 0, tokens_unknown_requests: 0 }],
  sources: [{ source: "claude-code", sessions: 7, requests: 200 }, { source: "codex", sessions: 5, requests: 100 }],
  imported: [{ source: "claude-code", runs: 7 }],
});

const fakeCard: WrappedCardRenderer = vi.fn(async () => ({ src: "data:image/png;base64,AA==", blob: new Blob(["card"], { type: "image/png" }) }));
const fakeStoryCard: WrappedStoryCardRenderer = vi.fn(async () => ({ src: "data:image/png;base64,AA==", blob: new Blob(["story-card"], { type: "image/png" }) }));

async function mount(answer: () => Promise<Wrapped> = async () => year(), options: { go?: (hash: string) => void; cards?: WrappedCardRenderer; storyCards?: WrappedStoryCardRenderer; shownYear?: number } = {}) {
  const go = options.go ?? vi.fn<(hash: string) => void>();
  const v2 = { wrapped: vi.fn(answer) } as unknown as Client;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => { root!.render(createElement(WrappedPage, { v2, year: options.shownYear ?? 2025, go, cards: options.cards, storyCards: options.storyCards ?? fakeStoryCard })); });
  return { go, v2 };
}

const button = (name: string) => [...document.querySelectorAll("button")].find((item) => item.textContent === name)!;
const chooseView = async (name: "Story" | "Details") => {
  const input = [...document.querySelectorAll<HTMLInputElement>('input[name="unwrapped-view"]')].find((item) => item.parentElement?.textContent === name)!;
  await act(async () => { input.click(); });
};
describe("WrappedPage", () => {
  it("keeps personal metrics behind the start coverage and privacy briefing", async () => {
    const { v2 } = await mount();
    expect(v2.wrapped).toHaveBeenCalledTimes(1);
    expect(v2.wrapped).toHaveBeenCalledWith(2025, expect.any(String), expect.any(AbortSignal));
    const text = document.body.textContent ?? "";
    expect(text).toContain("America/Los_Angeles");
    expect(text).toContain("Claude Code");
    expect(text).toContain("Codex");
    expect(text).not.toContain("Selected source");
    expect(text).not.toContain("claude-agent");
    expect(text).toContain("Partly read");
    expect(text).toContain("Nothing is uploaded");
    expect(text).not.toContain("6.3M");
    expect(text).not.toContain("12 sessions");
    await act(async () => {});
    expect(document.querySelector('img[alt="AgentRun Unwrapped LED story card 01"]')).not.toBeNull();
  });

  it("reveals the year, toolkit and observed work style without treating volume as impact", async () => {
    await mount(async () => year(), { cards: fakeCard });
    await act(async () => { button("See my year").click(); });
    await act(async () => {});
    expect(document.body.textContent).toContain("5days");
    expect(document.body.textContent).toContain("12sessions");
    expect(document.body.textContent).toContain("Codex is missing from this recap");
    expect(document.querySelector('img[alt="AgentRun Unwrapped LED story card 02"]')).not.toBeNull();
    expect(document.querySelector('ul[aria-label="Recorded sessions by month"]')).not.toBeNull();
    await act(async () => { button("Next").click(); });
    await act(async () => {});
    const toolkit = document.body.textContent ?? "";
    expect(toolkit).toContain("Most recorded usage");
    expect(toolkit).toContain("Claude Code");
    expect(toolkit).not.toContain("Recorded toolkit");
    expect(toolkit).not.toContain("claude-agent");
    expect(toolkit).toContain("Not recorded");
    expect(toolkit).not.toContain("impact");
    expect(toolkit).not.toContain("Cache hit rate");
    expect(document.querySelector('img[alt="AgentRun Unwrapped LED story card 01"]')).toBeNull();
    await act(async () => { button("Next").click(); });
    await act(async () => {});
    expect(document.body.textContent).toContain("The Daylight Double Agent.");
    expect(document.body.textContent).toContain("not a personality assessment");
    expect(document.body.textContent).toContain("Shift basis");
    expect(document.body.textContent).toContain("5 active days across 12 recorded sessions.");
    expect(document.body.textContent).toContain("Role basis");
    expect(document.body.textContent).toContain("2 toolkits had substantial recorded use across 12 sessions.");
    expect(document.body.textContent).toContain("Mar 2, 2025 to Jun 3, 2025");
    expect(document.querySelector('img[alt="AgentRun Unwrapped LED story card 07"]')).not.toBeNull();
    await act(async () => { button("Next").click(); });
    await act(async () => {});
    expect(document.body.textContent).toContain("Codex is missing from this recap");
    expect(document.querySelector('img[alt="Preview of your AgentRun Unwrapped share card"]')).not.toBeNull();
  });

  it("names the toolkit with the most recorded sessions instead of its list position", async () => {
    const summary = deriveWrappedSummary(counts) as Wrapped["summary"];
    const mixed = {
      ...summary,
      metrics: {
        ...summary.metrics,
        harness_mix: [
          { harness: "codex", value: 3, unit: "sessions", denominator: 12 },
          { harness: "claude-agent", value: 9, unit: "sessions", denominator: 12 },
          { harness: "unknown", value: 0, unit: "sessions", denominator: 12 },
        ],
      },
    } as Wrapped["summary"];
    await mount(async () => year(mixed));
    await act(async () => { button("Field kit").click(); });
    const text = document.body.textContent ?? "";
    expect(text).toContain("Most recorded usageClaude Code");
    expect(text).toContain("Codex3 sessions");
    expect(text).toContain("Claude Code9 sessions");
  });

  it("uses the summary session metric for both the story and the share payload when legacy totals differ", async () => {
    const summary = deriveWrappedSummary({
      ...counts,
      qualifying_sessions: 408,
      harnesses: [{ harness: "claude-agent", qualifying_sessions: 200 }, { harness: "codex", qualifying_sessions: 208 }],
      sources: [
        { ...counts.sources[0]!, qualifying_sessions: 200 },
        { ...counts.sources[1]!, qualifying_sessions: 208 },
      ],
    });
    const payloads: WrappedSharePayload[] = [];
    const cards: WrappedCardRenderer = async (payload) => { payloads.push(payload); return fakeCard(payload, "portrait"); };
    await mount(async () => ({ ...year(summary as Wrapped["summary"]), sessions: 409 }), { cards });
    await act(async () => { button("See my year").click(); });
    expect(document.body.textContent).toContain("408sessions");
    expect(document.body.textContent).not.toContain("409sessions");
    await act(async () => { button("Skip to share card").click(); });
    await act(async () => {});
    expect(document.body.textContent).toContain("Redacted");
    const sessions = [...document.querySelectorAll<HTMLElement>('[role="switch"]')][1]!;
    await act(async () => { sessions.click(); });
    await act(async () => {});
    expect(payloads.at(-1)?.stats?.qualifying_sessions).toBe(408);
  });

  it("shows low activity as an observed low-data snapshot, not as a failure", async () => {
    const low = deriveWrappedSummary({ ...counts, qualifying_sessions: 2, requests: 2, tokens: null, days: [{ day: "2025-03-02", requests: 2 }], months: [{ month: "2025-03", qualifying_sessions: 2, requests: 2, active_days: 1 }], harnesses: [{ harness: "unknown", qualifying_sessions: 2 }] });
    await mount(async () => year(low as Wrapped["summary"]));
    await act(async () => { button("Your codename").click(); });
    expect(document.body.textContent).toContain("The New Recruit.");
    expect(document.body.textContent).toContain("2 recorded sessions");
    expect(document.body.textContent).not.toMatch(/failed|failure/i);
    expect(button("Declassify").disabled).toBe(true);
    expect(button("Skip to share card")).toBeUndefined();
  });

  it("keeps date-only coverage on the recorded calendar day in a positive time zone", async () => {
    const summary = deriveWrappedSummary({ ...counts, timezone: "Pacific/Auckland" });
    await mount(async () => year(summary as Wrapped["summary"]));
    expect(document.body.textContent).toContain("Mar 2, 2025 to Jun 3, 2025");
    expect(document.body.textContent).not.toContain("Mar 3, 2025 to Jun 4, 2025");
  });

  it("labels an unknown harness as not recorded without turning it into a zero", async () => {
    await mount();
    await act(async () => { button("Field kit").click(); });
    const unknown = [...document.querySelectorAll("li")].find((item) => item.textContent?.startsWith("Not recorded"));
    expect(unknown?.textContent).toBe("Not recorded");
  });

  it("assigns an in-memory variant when browser storage is unavailable", () => {
    const blocked = {
      getItem: () => { throw new DOMException("blocked", "SecurityError"); },
      setItem: () => { throw new DOMException("blocked", "SecurityError"); },
    };
    expect(wrappedVariant(blocked, () => 0.1)).toBe("type_led");
  });

  it("offers setup for an empty period and never presents fixture data as the person's recap", async () => {
    const go = vi.fn<(hash: string) => void>();
    const empty = deriveWrappedSummary({ ...counts, qualifying_sessions: 0, requests: 0, tokens: null, days: [], months: [], harnesses: [], sources: [] });
    await mount(async () => year(empty as Wrapped["summary"]), { go });
    expect(document.body.textContent).toContain("No eligible sessions were found");
    expect(document.body.textContent).not.toContain("Sample recap");
    await act(async () => { button("Go to setup").click(); });
    expect(go).toHaveBeenCalledWith("#/agents/connect");
  });

  it("shows the inclusive end of a past year instead of its excluded cutoff", async () => {
    const summary = { ...year().summary, year: 2024, cutoff: "2025-01-01T08:00:00.000Z" } satisfies Wrapped["summary"];
    await mount(async () => year(summary), { shownYear: 2024 });
    const text = document.body.textContent ?? "";
    expect(text).toContain("Covered through");
    expect(text).toContain("December 31, 2024");
    expect(text).not.toContain("January 1, 2025");
  });

  it("moves between steps with the keyboard and can skip directly to the share card", async () => {
    await mount(async () => year(), { cards: fakeCard });
    const story = document.querySelector<HTMLElement>('section[aria-label*="Left and Right Arrow"]')!;
    story.focus();
    await act(async () => { story.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
    expect(document.body.textContent).toContain("Active days");
    await act(async () => { button("Skip to share card").click(); });
    expect(document.querySelector('[role="radiogroup"][aria-label="Card format"]')).not.toBeNull();
  });

  it("builds the preview from the public allowlist and stores only the experiment variant", async () => {
    const seen: WrappedSharePayload[] = [];
    const cards: WrappedCardRenderer = async (payload) => { seen.push(payload); return fakeCard(payload, "portrait"); };
    await mount(async () => year(), { cards });
    await act(async () => { button("Skip to share card").click(); });
    await act(async () => {});
    expect(seen[0]).toMatchObject({ schema: "wrapped-share/1", year: 2025, work_style: { shift: { id: "day" }, role: { id: "multi_harness" } } });
    expect(JSON.stringify(seen[0])).not.toMatch(/timezone|cost|tokens|project|path|username|cutoff/);
    expect([...memory.keys()]).toEqual(["agentrun.unwrapped.variant"]);
    const switches = [...document.querySelectorAll<HTMLElement>('[role="switch"]')];
    await act(async () => { switches[0]!.click(); switches[1]!.click(); switches[2]!.click(); });
    await act(async () => {});
    expect(seen.at(-1)?.stats).toMatchObject({ active_days: 5, qualifying_sessions: 12 });
    expect(seen.at(-1)?.stats?.harness_mix).toBeDefined();
  });

  it("shares one PNG file with one variant-only campaign link when file sharing is supported", async () => {
    const share = vi.fn<(data: ShareData) => Promise<void>>(async () => undefined);
    Object.defineProperty(navigator, "share", { configurable: true, value: share });
    Object.defineProperty(navigator, "canShare", { configurable: true, value: () => true });
    await mount(async () => year(), { cards: fakeCard });
    await act(async () => { button("Skip to share card").click(); });
    await act(async () => {});
    await act(async () => { button("Share card").click(); });
    const sent = share.mock.calls[0]![0] as ShareData;
    expect(sent.files).toHaveLength(1);
    expect(sent.files?.[0]?.name).toBe("agentrun-unwrapped-2025-portrait.png");
    expect(sent.text).toMatch(/^https:\/\/agentrun\.ai\/unwrapped\?variant=(type_led|stats_led)$/);
    expect(sent.text).not.toContain("2025");
  });

  it("keeps export unavailable when the share card cannot be encoded", async () => {
    const failed: WrappedCardRenderer = async () => { throw new Error("PNG encoding failed"); };
    await mount(async () => year(), { cards: failed });
    await act(async () => { button("Skip to share card").click(); });
    await act(async () => {});
    expect(document.body.textContent).toContain("The card preview could not be created");
    expect(button("Download PNG").disabled).toBe(true);
    expect(document.querySelector('img[alt="Preview of your AgentRun Unwrapped share card"]')).toBeNull();
  });

  it("keeps cost and tokens in private Details and exposes no export there", async () => {
    await mount();
    await chooseView("Details");
    const text = document.body.textContent ?? "";
    expect(text).toContain("6.3M tokens");
    expect(text).toContain("$42.50");
    expect(text).toContain("cannot be exported");
    expect(text).not.toContain("Download PNG");
    expect(document.querySelector("[data-cards]")).toBeNull();
  });

  it("keeps stored cache and secret figures in Details after source sessions are gone", async () => {
    const empty = deriveWrappedSummary({ ...counts, qualifying_sessions: 0, requests: 0, tokens: null, days: [], months: [], harnesses: [], sources: [] });
    const stored = {
      ...year(empty as Wrapped["summary"]),
      sessions: 0,
      turns: 0,
      requests: 0,
      cache: {
        runs: 4,
        hit_rate: 0.75,
        breaks: { model: 2, idle: 1, compaction: 0, edited: 0, sidechain: 0, unknown: 0 },
        extra_cost_usd: { model: 1.5, idle: 0.5, compaction: 0, edited: 0, sidechain: 0, unknown: 0 },
        unpriced_breaks: 1,
      },
      secrets: { runs: 4, runs_holding: 2, removed: 3 },
    } satisfies Wrapped;
    await mount(async () => stored);
    await chooseView("Details");
    const text = document.body.textContent ?? "";
    expect(text).toContain("Stored cache details");
    expect(text).toContain("Model change 2");
    expect(text).toContain("$2.00 1 break has no known price");
    expect(text).toContain("Stored secret-removal details");
    expect(text).toContain("Keys and tokens removed3");
    expect(text).not.toContain("Download PNG");
  });

  it("keeps retrying a 503 without replacing the loading state with an error", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const busy = () => Object.assign(new ClientError(503, "unavailable", "still being read", true), {
      retryAfterMs: 5_000,
      details: { sources: [
        { source: "claude-code", display_name: "Claude Code", status: "read" },
        { source: "codex", display_name: "Codex", status: "reading" },
      ] },
    });
    await mount(async () => { calls += 1; if (calls < 2) throw busy(); return year(); });
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(document.body.textContent).toContain("See how you worked with agents this year.");
    expect(document.body.textContent).toContain("Private by default");
    expect(document.body.textContent).toContain("CodexReading");
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(calls).toBe(2);
    expect(document.body.textContent).toContain("Source coverage");
  });

  it("keeps the server's refusal reason and does not retry it", async () => {
    let calls = 0;
    await mount(async () => { calls += 1; throw new ClientError(403, "forbidden", "This server does not expose local session files."); });
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("This server does not expose local session files.");
    expect(calls).toBe(1);
  });

  it("keeps the existing wrapped address and year navigation in Details", async () => {
    const { go } = await mount();
    await chooseView("Details");
    await act(async () => { button("Previous year").click(); });
    expect(go).toHaveBeenCalledWith("#/wrapped?year=2024");
    expect(route("#/wrapped")).toEqual({ section: "wrapped" });
    expect(route("#/wrapped?year=2025")).toEqual({ section: "wrapped", year: 2025 });
  });
});
