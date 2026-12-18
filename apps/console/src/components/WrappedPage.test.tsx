import { deriveWrappedSummary } from "@parcha/agentrun-wrapped";
import type { WrappedCardRenderOptions } from "@parcha/agentrun-wrapped/wall";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { route } from "@/App";
import { ClientError, type Client } from "@/lib/client";
import type { Wrapped } from "@/lib/v2";
import { type WrappedCardPlayer, type WrappedCardPlayerFactory } from "@/lib/wrappedCardPlayer";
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
  document.title = "AgentRun";
  localStorage.clear();
  vi.useRealTimers();
  if (shareDescriptor) Object.defineProperty(navigator, "share", shareDescriptor); else delete (navigator as { share?: unknown }).share;
  if (canShareDescriptor) Object.defineProperty(navigator, "canShare", canShareDescriptor); else delete (navigator as { canShare?: unknown }).canShare;
});

const counts = {
  surface: "local" as const,
  year: 2025,
  timezone: "America/Los_Angeles",
  cutoff: "2025-12-17T20:00:00.000Z",
  session_unit: "sessions" as const,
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
    { source: "claude-code", harness: "claude-agent", status: "read" as const, qualifying_sessions: 7, requests: 200, unread_files: 0, first_day: "2025-03-02", last_day: "2025-06-03" },
    { source: "codex", harness: "codex", status: "partial" as const, qualifying_sessions: 5, requests: 100, unread_files: 1, first_day: "2025-03-03", last_day: "2025-05-03" },
  ],
  requests_by_local_hour: Array.from({ length: 24 }, (_, hour) => hour === 14 ? 300 : 0),
  requests_by_local_weekday: [0, 200, 100, 0, 0, 0, 0],
  untimed_requests: 0,
  total_prompts: 150,
  total_requests: 300,
  session_prompt_buckets: { zero: 0, one: 2, two: 2, three: 2, four: 2, five: 2, six: 2, seven_plus: 0 },
  session_active_minute_buckets: { under_15: 3, from_15_to_59: 5, from_60_to_239: 4, from_240: 0 },
};

const summary = deriveWrappedSummary(counts) as Wrapped["summary"];
const year = (override: Partial<Wrapped> = {}, customSummary: Wrapped["summary"] = summary): Wrapped => ({
  summary: customSummary,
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
  days: counts.days.map((entry) => ({ ...entry, tokens: entry.requests * 10_000 })),
  hours: [...counts.requests_by_local_hour],
  weekdays: [...counts.requests_by_local_weekday],
  active_ms: 7_200_000,
  harnesses: [{ harness: "claude-agent", sessions: 7, requests: 200, tokens: 4_000_000, tokens_unknown_requests: 0, sources: ["claude-code"] }, { harness: "codex", sessions: 5, requests: 100, tokens: 2_300_000, tokens_unknown_requests: 0, sources: ["codex"] }],
  models: [{ model: "anthropic/claude-sonnet", requests: 200, tokens: 4_000_000, cost_usd: 30, unpriced_requests: 0, tokens_unknown_requests: 0 }],
  sources: [{ source: "claude-code", sessions: 7, requests: 200 }, { source: "codex", sessions: 5, requests: 100 }],
  imported: [{ source: "claude-code", runs: 7 }],
  ...override,
});

type PlayerRecord = { options: WrappedCardRenderOptions; enter: () => Promise<void>; exit: () => Promise<void>; pause: () => void; resume: () => void };
let players: PlayerRecord[] = [];
const fakePlayerFactory = vi.fn((canvas: HTMLCanvasElement, options: WrappedCardRenderOptions): WrappedCardPlayer => {
  canvas.width = options.format === "square" ? 1080 : 1080;
  canvas.height = options.format === "square" ? 1080 : 1920;
  const record: PlayerRecord = { options, enter: vi.fn(async () => undefined) as unknown as () => Promise<void>, exit: vi.fn(async () => undefined) as unknown as () => Promise<void>, pause: vi.fn() as unknown as () => void, resume: vi.fn() as unknown as () => void };
  players.push(record);
  return { ready: Promise.resolve(), enter: record.enter, exit: record.exit, pause: record.pause, resume: record.resume, destroy: vi.fn() };
}) as unknown as WrappedCardPlayerFactory;

async function mount(answer: () => Promise<Wrapped> = async () => year(), options: { go?: (hash: string) => void; playerFactory?: WrappedCardPlayerFactory; shownYear?: number } = {}) {
  players = [];
  const go = options.go ?? vi.fn<(hash: string) => void>();
  const v2 = { wrapped: vi.fn(answer) } as unknown as Client;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => { root!.render(createElement(WrappedPage, { v2, year: options.shownYear ?? 2025, go, playerFactory: options.playerFactory ?? fakePlayerFactory })); });
  await act(async () => {});
  return { go, v2 };
}

const textButton = (name: string) => [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === name)!;
const namedButton = (name: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;
const click = async (element: HTMLElement) => { await act(async () => { element.click(); }); await act(async () => {}); };
const openFile = () => click(textButton("Open your file"));

describe("WrappedPage", () => {
  it("keeps the one-screen briefing private and does not draw a card before opening the file", async () => {
    const { v2 } = await mount();
    expect(v2.wrapped).toHaveBeenCalledTimes(1);
    expect(v2.wrapped).toHaveBeenCalledWith(2025, expect.any(String), expect.any(AbortSignal));
    expect(document.body.textContent).toContain("America/Los_Angeles");
    expect(document.body.textContent).toContain("Claude Code");
    expect(document.body.textContent).toContain("Codex");
    expect(document.body.textContent).toContain("Nothing is uploaded");
    expect(textButton("Open your file")).toBeTruthy();
    expect(document.querySelector("canvas")).toBeNull();
  });

  it("plays the requested card order on live canvases and drops no-data cards", async () => {
    await mount();
    await openFile();
    expect(document.querySelector('canvas[aria-label*="01"]')).not.toBeNull();
    await click(namedButton("Next card"));
    expect(document.querySelector('canvas[aria-label*="02"]')).not.toBeNull();
    await click(namedButton("Next card"));
    expect(document.querySelector('canvas[aria-label*="09"]')).not.toBeNull();
    await click(namedButton("Next card"));
    expect(document.querySelector('canvas[aria-label*="05"]')).not.toBeNull();
    await click(namedButton("Next card"));
    expect(document.body.textContent).toContain("Field kit");
    expect(document.body.textContent).toContain("Claude Code");
    expect(document.body.textContent).toContain("7");
    expect(document.body.textContent).toContain("Not recorded");
    await click(namedButton("Next card"));
    expect(document.body.textContent).toContain("Compiling your file");
    await click(namedButton("Next card"));
    expect(document.querySelector('canvas[aria-label*="07"]')).not.toBeNull();
    expect(document.querySelectorAll("img")).toHaveLength(0);
  });

  it("auto-advances cards after six and a half seconds, with a shorter compiling beat", async () => {
    vi.useFakeTimers();
    await mount();
    await openFile();
    expect(document.querySelector('canvas[aria-label*="01"]')).not.toBeNull();
    await act(async () => { vi.advanceTimersByTime(6_500); });
    expect(document.querySelector('canvas[aria-label*="02"]')).not.toBeNull();
    await act(async () => { vi.advanceTimersByTime(6_500); });
    await act(async () => { vi.advanceTimersByTime(6_500); });
    await act(async () => { vi.advanceTimersByTime(6_500); });
    await act(async () => { vi.advanceTimersByTime(6_500); });
    expect(document.body.textContent).toContain("Compiling your file");
    await act(async () => { vi.advanceTimersByTime(1_500); });
    expect(document.querySelector('canvas[aria-label*="07"]')).not.toBeNull();
  });

  it("supports back, next, pause and reduced-motion keyboard control", async () => {
    vi.useFakeTimers();
    await mount();
    await openFile();
    await click(namedButton("Next card"));
    expect(document.querySelector('canvas[aria-label*="02"]')).not.toBeNull();
    await click(namedButton("Previous card"));
    expect(document.querySelector('canvas[aria-label*="01"]')).not.toBeNull();
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: " " })); });
    await act(async () => { vi.advanceTimersByTime(6_500); });
    expect(document.querySelector('canvas[aria-label*="01"]')).not.toBeNull();
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: " " })); });
    await act(async () => { vi.advanceTimersByTime(6_500); });
    expect(document.querySelector('canvas[aria-label*="02"]')).not.toBeNull();

    const originalMatchMedia = globalThis.matchMedia;
    globalThis.matchMedia = (() => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof globalThis.matchMedia;
    act(() => root?.unmount());
    root = undefined;
    document.body.innerHTML = "";
    await mount();
    await openFile();
    await act(async () => { vi.advanceTimersByTime(20_000); });
    expect(document.querySelector('canvas[aria-label*="01"]')).not.toBeNull();
    globalThis.matchMedia = originalMatchMedia;
  });

  it("keeps source gaps visible on every card and opens the basis sheet over a paused card", async () => {
    await mount();
    await openFile();
    expect(document.body.textContent).toContain("Codex is missing from this recap");
    await click(textButton("Sources and methods"));
    expect(document.body.textContent).toContain("Shift basis");
    expect(document.body.textContent).toContain("Role basis");
    expect(document.body.textContent).toContain("Observed window");
    const dialogClose = [...document.querySelectorAll<HTMLButtonElement>('button[aria-label="Close"]')].at(-1)!;
    await click(dialogClose);
    await click(textButton("Skip to share card"));
    expect(document.body.textContent).toContain("Codex is missing from this recap");
  });

  it("skips directly to the share canvas without another API request or private URL data", async () => {
    await mount();
    await openFile();
    const reads = document.querySelectorAll("canvas").length;
    await click(textButton("Skip to share card"));
    expect(document.querySelector('[role="radiogroup"][aria-label="Card format"]')).not.toBeNull();
    expect(document.querySelectorAll("canvas").length).toBeGreaterThanOrEqual(reads);
    expect(document.body.textContent).toContain("Redacted");
    expect((document.body.textContent ?? "")).toContain("Every agent has a file. Open yours.");
    expect((location.href + document.title + [...memory.keys()].join(",")).includes("America/Los_Angeles")).toBe(false);
    expect([...memory.keys()]).toEqual(["agentrun.unwrapped.variant"]);
  });

  it("shows the private Details view only after closing the story and never offers export there", async () => {
    await mount();
    await click(textButton("Close"));
    expect(document.body.textContent).toContain("6.3M tokens");
    expect(document.body.textContent).toContain("$42.50");
    expect(document.body.textContent).not.toContain("Download PNG");
  });

  it("uses summary metrics for the private session total when the legacy total differs", async () => {
    const mismatch = { ...summary, metrics: { ...summary.metrics, qualifying_sessions: { ...summary.metrics.qualifying_sessions, value: 408 } } };
    await mount(async () => year({ sessions: 409 }, mismatch));
    await click(textButton("Close"));
    expect(document.body.textContent).toContain("408 sessions");
    expect(document.body.textContent).not.toContain("409 sessions");
  });

  it("returns to the console when Escape closes the briefing", async () => {
    await mount();
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(document.body.textContent).toContain("6.3M tokens");
    expect(document.body.textContent).not.toContain("Open your file");
  });

  it("shares the live canvas file with a variant-only campaign link", async () => {
    const share = vi.fn<(data: ShareData) => Promise<void>>(async () => undefined);
    Object.defineProperty(navigator, "share", { configurable: true, value: share });
    Object.defineProperty(navigator, "canShare", { configurable: true, value: () => true });
    const factory: WrappedCardPlayerFactory = (canvas, options) => {
      canvas.toBlob = (callback) => callback(new Blob(["png"], { type: "image/png" }));
      return fakePlayerFactory(canvas, options);
    };
    await mount(async () => year(), { playerFactory: factory });
    await openFile();
    await click(textButton("Skip to share card"));
    await click(textButton("Share card"));
    const sent = share.mock.calls[0]?.[0] as ShareData;
    expect(sent.files).toHaveLength(1);
    expect(sent.files?.[0]?.name).toBe("agentrun-unwrapped-2025-portrait.png");
    expect(sent.text).toMatch(/^https:\/\/agentrun\.ai\/unwrapped\?variant=(type_led|stats_led)$/);
    expect(sent.text).not.toContain("2025");
  });

  it("offers setup for an empty period without presenting fixture data", async () => {
    const empty = deriveWrappedSummary({ ...counts, qualifying_sessions: 0, requests: 0, tokens: null, days: [], months: [], harnesses: [], sources: [] }) as Wrapped["summary"];
    const go = vi.fn<(hash: string) => void>();
    await mount(async () => year({ sessions: 0, requests: 0, days: [], hours: Array(24).fill(0), summary: empty }), { go });
    expect(document.body.textContent).toContain("No eligible sessions were found");
    expect(document.body.textContent).not.toContain("Sample recap");
    await click(textButton("Go to setup"));
    expect(go).toHaveBeenCalledWith("#/agents/connect");
  });

  it("keeps retry progress readable while the server returns 503", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const answer = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw Object.assign(new ClientError(503, "unavailable", "still being read", true), { retryAfterMs: 5_000, details: { sources: [{ source: "claude-code", display_name: "Claude Code", status: "read" }, { source: "codex", display_name: "Codex", status: "reading" }] } });
      return year();
    });
    await mount(answer);
    expect(document.body.textContent).toContain("Codex");
    expect(document.body.textContent).toContain("Reading");
    expect(document.body.textContent).not.toContain("Active days");
    await act(async () => { vi.advanceTimersByTime(5_000); });
    await act(async () => {});
    expect(calls).toBe(2);
  });

  it("keeps the existing wrapped route parser", () => {
    expect(route("#/wrapped")).toEqual({ section: "wrapped" });
    expect(route("#/wrapped?year=2025")).toEqual({ section: "wrapped", year: 2025 });
  });
});
