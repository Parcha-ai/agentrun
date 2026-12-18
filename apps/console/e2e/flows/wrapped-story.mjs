import { check } from "../harness.mjs";

const year = 2026;
const metric = (value, unit, denominator = null) => ({ value, unit, denominator });
const months = Array.from({ length: 12 }, (_, index) => {
  const month = `${year}-${String(index + 1).padStart(2, "0")}`;
  const sessions = index === 2 ? 8 : index === 5 ? 4 : 0;
  return { month, qualifying_sessions: metric(sessions, "sessions", 12), requests: metric(sessions * 20, "requests", 240), active_days: metric(sessions ? 2 : 0, "days", 5) };
});

const response = {
  year,
  sessions: 12,
  turns: 40,
  requests: 240,
  tokens: { input: 1_000_000, output: 200_000, cache_read: 4_000_000, cache_write: 100_000 },
  cost_usd: 42.5,
  unpriced_requests: 0,
  tokens_unknown_requests: 0,
  time_unknown_requests: 0,
  unread_files: 1,
  cache: { runs: 10, hit_rate: 0.8, breaks: { model: 0, idle: 0, compaction: 0, edited: 0, sidechain: 0, unknown: 0 }, extra_cost_usd: { model: 0, idle: 0, compaction: 0, edited: 0, sidechain: 0, unknown: 0 }, unpriced_breaks: 0 },
  secrets: null,
  days: [{ day: "2026-03-02", requests: 100, tokens: 3_000_000 }, { day: "2026-03-03", requests: 20, tokens: 300_000 }, { day: "2026-04-03", requests: 20, tokens: 300_000 }, { day: "2026-05-03", requests: 20, tokens: 300_000 }, { day: "2026-06-03", requests: 80, tokens: 1_400_000 }],
  hours: Array.from({ length: 24 }, (_, hour) => hour === 14 ? 240 : 0),
  weekdays: Array.from({ length: 7 }, () => 0),
  active_ms: 7_200_000,
  harnesses: [],
  models: [],
  sources: [],
  imported: [],
  summary: {
    schema: "wrapped-summary/1",
    surface: "local",
    year,
    timezone: "America/Los_Angeles",
    cutoff: "2026-12-17T20:00:00.000Z",
    observed_window: { first_day: "2026-03-02", last_day: "2026-09-03" },
    coverage: { sources: [
      { source: "claude-code", harness: "claude-agent", status: "read", qualifying_sessions: 7, requests: 140, unread_files: 0, observed_window: { first_day: "2026-03-02", last_day: "2026-09-03" } },
      { source: "codex", harness: "codex", status: "partial", qualifying_sessions: 5, requests: 100, unread_files: 1, observed_window: { first_day: "2026-03-03", last_day: "2026-08-03" } },
    ] },
    metrics: {
      active_days: metric(5, "days"),
      qualifying_sessions: metric(12, "sessions"),
      requests: metric(240, "requests"),
      tokens: metric(5_300_000, "tokens"),
      months,
      peak_month: { month: "2026-03", ...metric(160, "requests", 240) },
      harness_mix: [
        { harness: "claude-agent", ...metric(7, "sessions", 12) },
        { harness: "codex", ...metric(5, "sessions", 12) },
        { harness: "unknown", ...metric(0, "sessions", 12) },
      ],
    },
    work_style: {
      shift: {
        id: "day",
        reason: "eligible",
        basis: { qualifying_sessions: 12, active_days: 5, total_requests: 240, timed_requests: 240, weekday_timed_requests: 240, untimed_requests: 0, untimed_share: 0, night_requests: 0, night_share: 0, early_requests: 0, early_share: 0, weekend_requests: 0, weekend_share: 0, busiest_fifth_days: 1, busiest_fifth_requests: 140, busiest_fifth_share: 0.58, calendar_weeks: 27, active_weeks: 5, active_week_share: 0.19 },
      },
      role: {
        id: "multi_harness",
        reason: "eligible",
        basis: { qualifying_sessions: 12, active_days: 5, qualifying_harnesses: 2, dominant_harness_sessions: 7, dominant_harness_share: 0.58, total_prompts: 120, total_requests: 240, requests_per_prompt: 2, long_sessions: 4, long_session_share: 0.33, short_prompt_sessions: 3, short_prompt_session_share: 0.25, median_prompts_per_session: 4 },
      },
      rule_version: "work-style/2",
      window: { first_day: "2026-03-02", last_day: "2026-09-03" },
    },
    cards: {
      year: { eligible: true, reason: "eligible" },
      toolkit: { eligible: true, reason: "eligible" },
      work_style: { eligible: true, reason: "eligible" },
      share: { eligible: true, reason: "eligible" },
    },
  },
};

export default {
  name: "wrapped-story",
  signedIn: true,
  async run({ page, base }) {
    let wrappedReads = 0;
    await page.route("**/v2/wrapped?*", async (route) => {
      wrappedReads += 1;
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(response) });
    });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${base}/#/wrapped`);
    await page.getByRole("heading", { name: "Open your file" }).waitFor();
    check(await page.locator("canvas").count() === 0, "the story card rendered before the briefing was opened");
    check(wrappedReads === 1, `the story read Wrapped ${wrappedReads} times`);
    check(await page.getByText("Nothing is uploaded.").isVisible(), "the privacy promise is missing");
    check(await page.getByText("Partly read").isVisible(), "partial source coverage is hidden");
    check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "the start step overflows a phone");
    await page.getByRole("button", { name: "Open your file" }).click();
    await page.locator('canvas[aria-label*="01"]').waitFor();
    check(await page.locator("img").count() === 0, "the story used an image instead of a live canvas");

    const laterApiRequests = [];
    page.on("request", (request) => {
      if (new URL(request.url()).pathname.startsWith("/v2/")) laterApiRequests.push(request.url());
    });
    await page.getByRole("button", { name: "Next card" }).click();
    await page.locator('canvas[aria-label*="02"]').waitFor();
    await page.getByRole("button", { name: "Next card" }).click();
    await page.locator('canvas[aria-label*="09"]').waitFor();
    await page.getByRole("button", { name: "Next card" }).click();
    await page.locator('canvas[aria-label*="05"]').waitFor();
    await page.getByRole("button", { name: "Next card" }).click();
    check(await page.getByText("Claude Code", { exact: true }).isVisible(), "the toolkit display name is missing");
    check(await page.getByText("Not recorded", { exact: true }).first().isVisible(), "unknown harness use is not named as not recorded");
    await page.getByRole("button", { name: "Next card" }).click();
    check(await page.getByText("Compiling your file").isVisible(), "the compiling beat is missing");
    await page.getByRole("button", { name: "Next card" }).click();
    await page.locator('canvas[aria-label*="07"]').waitFor();
    check(await page.locator('canvas[aria-label*="07"]').isVisible(), "the work style card was not revealed");
    await page.getByRole("button", { name: "Skip to share card" }).click();
    await page.getByRole("radiogroup", { name: "Card format" }).waitFor();
    await page.getByText("Square", { exact: true }).click();
    await page.getByRole("switch", { name: "Active days" }).click();
    await page.locator('canvas[aria-label*="share"]:visible').waitFor();
    check(await page.getByText("Every agent has a file. Open yours.").isVisible(), "the share line is missing");
    check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "the share step overflows a phone");

    await page.setViewportSize({ width: 1440, height: 900 });
    check(await page.locator('canvas[aria-label*="share"]:visible').isVisible(), "the share preview is not visible on desktop");
    check(laterApiRequests.length === 0, `story controls made API requests: ${laterApiRequests.join(", ")}`);
    const privacy = await page.evaluate(() => ({
      url: location.href,
      title: document.title,
      storage: Object.keys(localStorage),
    }));
    check(!JSON.stringify(privacy).includes("America/Los_Angeles"), "summary data escaped into browser metadata");
    check(privacy.storage.length === 1 && privacy.storage[0] === "agentrun.unwrapped.variant", `unexpected stored data: ${privacy.storage.join(", ")}`);
  },
};
