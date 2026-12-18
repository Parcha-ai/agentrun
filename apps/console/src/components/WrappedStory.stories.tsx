import { deriveWrappedSummary, type WrappedSummaryCounts } from "@parcha/agentrun-wrapped";
import type { Meta, StoryObj } from "@storybook/react-vite";
import type { Wrapped } from "@/lib/v2";
import { WrappedStory } from "./WrappedStory";

const counts: WrappedSummaryCounts = {
  surface: "local",
  year: 2026,
  timezone: "America/Los_Angeles",
  cutoff: "2026-12-17T20:00:00.000Z",
  session_unit: "sessions",
  qualifying_sessions: 18,
  requests: 420,
  tokens: 8_400_000,
  days: [
    { day: "2026-02-03", requests: 80 },
    { day: "2026-03-04", requests: 140 },
    { day: "2026-04-05", requests: 60 },
    { day: "2026-06-06", requests: 70 },
    { day: "2026-09-07", requests: 70 },
  ],
  months: [
    { month: "2026-02", qualifying_sessions: 3, requests: 80, active_days: 1 },
    { month: "2026-03", qualifying_sessions: 6, requests: 140, active_days: 1 },
    { month: "2026-04", qualifying_sessions: 3, requests: 60, active_days: 1 },
    { month: "2026-06", qualifying_sessions: 3, requests: 70, active_days: 1 },
    { month: "2026-09", qualifying_sessions: 3, requests: 70, active_days: 1 },
  ],
  harnesses: [
    { harness: "claude-agent", qualifying_sessions: 10 },
    { harness: "codex", qualifying_sessions: 7 },
    { harness: null, qualifying_sessions: 1 },
  ],
  sources: [
    { source: "claude-code", harness: "claude-agent", status: "read", qualifying_sessions: 10, requests: 260, unread_files: 0, first_day: "2026-02-03", last_day: "2026-09-07" },
    { source: "codex-with-a-source-label-that-is-intentionally-long-enough-to-wrap", harness: "codex", status: "partial", qualifying_sessions: 7, requests: 150, unread_files: 1, first_day: "2026-03-04", last_day: "2026-09-07" },
  ],
  requests_by_local_hour: Array.from({ length: 24 }, (_, hour) => hour === 14 ? 420 : 0),
  requests_by_local_weekday: [0, 210, 210, 0, 0, 0, 0],
  untimed_requests: 0,
  total_prompts: 210,
  total_requests: 420,
  session_prompt_buckets: { zero: 0, one: 3, two: 2, three: 3, four: 3, five: 3, six: 2, seven_plus: 2 },
  session_active_minute_buckets: { under_15: 4, from_15_to_59: 8, from_60_to_239: 6, from_240: 0 },
};

const fixture = (summary = deriveWrappedSummary(counts)): Wrapped => ({
  summary: summary as Wrapped["summary"],
  year: 2026,
  sessions: 18,
  turns: 54,
  requests: 420,
  tokens: { input: 2_000_000, output: 400_000, cache_read: 5_800_000, cache_write: 200_000 },
  cost_usd: 64,
  unpriced_requests: 0,
  tokens_unknown_requests: 0,
  time_unknown_requests: 0,
  unread_files: 1,
  cache: { runs: 12, hit_rate: 0.73, breaks: { model: 0, idle: 0, compaction: 0, edited: 0, sidechain: 0, unknown: 0 }, extra_cost_usd: { model: 0, idle: 0, compaction: 0, edited: 0, sidechain: 0, unknown: 0 }, unpriced_breaks: 0 },
  secrets: null,
  days: counts.days.map((entry) => ({ ...entry, tokens: entry.requests * 10_000 })),
  hours: [...(counts.requests_by_local_hour ?? [])],
  weekdays: Array.from({ length: 7 }, () => 0),
  active_ms: 0,
  harnesses: [],
  models: [],
  sources: [],
  imported: [],
});

const meta: Meta = { title: "Pages/Unwrapped" };
export default meta;
type Story = StoryObj;

export const PartialCoverage: Story = {
  render: () => <div className="min-h-screen bg-background text-foreground"><WrappedStory data={fixture()} onClose={() => {}} onSetup={() => {}} /></div>,
};

export const LowData: Story = {
  render: () => {
    const summary = deriveWrappedSummary({ ...counts, qualifying_sessions: 2, requests: 2, tokens: null, days: [{ day: "2026-09-07", requests: 2 }], months: [{ month: "2026-09", qualifying_sessions: 2, requests: 2, active_days: 1 }], harnesses: [{ harness: null, qualifying_sessions: 2 }] });
    return <div className="min-h-screen bg-background text-foreground"><WrappedStory data={fixture(summary)} onClose={() => {}} onSetup={() => {}} /></div>;
  },
};

export const Phone: Story = {
  ...PartialCoverage,
  globals: { viewport: { value: "mobile1" } },
};
