import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClientError } from "./client";
import { agentInputOf } from "./inputForm";
import { bodyOf, capOf, capWords, disabledWords, type Draft, draftOf, type Schedule, emptyDraft, emptyWebhook, firingWords, instantOf, issuesOf, patchOf, scheduleLine, span, utcWhen, wallOf, webhookBodyOf } from "./schedules";
import type { Firing } from "./v2";

const draft = (over: Partial<Draft>): Draft => ({ ...emptyDraft(), agentId: "triage", content: "Triage last night's issues.", maxCost: "2", ...over });
const trigger = (over: Partial<Schedule> = {}): Schedule => ({
  id: "trg_1", name: "nightly triage", enabled: true, source: { kind: "schedule", cron: "30 1 * * *", timezone: "America/Los_Angeles" },
  target: { kind: "start_run", agent_id: "triage", input: { content: "Triage last night's issues." }, max_cost_usd: 2 },
  catchup_window_s: 300, max_active_runs: null, failures_in_a_row: 0, disabled: null, last_run_id: null,
  created_at: "2026-11-04T00:00:00Z", updated_at: "2026-11-04T00:00:00Z", next_at: "2026-11-05T09:30:00Z", last_firing: null, ...over,
});
const firing = (over: Partial<Firing>): Firing => ({ key: "fir_1", by: "schedule", nominal_at: "2026-11-05T09:30:00Z", status: "started", at: "2026-11-05T09:30:01Z", run_id: null, reason: null, error: null, ...over });

// A one-time "at" and an interval's start are typed in the browser's own zone: the tests pin it.
beforeEach(() => { vi.stubEnv("TZ", "UTC"); });
afterEach(() => { vi.unstubAllEnvs(); });

// A schedule's whole line, in the viewer's time with the zone said once: the schedule's own time and zone in parentheses
// when its zone is another, and its next time with its day and zone.
describe("a schedule's line", () => {
  const cron = (line: string, timezone: string): Schedule["source"] => ({ kind: "schedule", cron: line, timezone });
  const NY = { zone: "America/New_York" };

  it("reads a UTC schedule in a New York viewer's time, with its own time in parentheses (the QA case)", () => {
    expect(scheduleLine(cron("0 8 * * 1", "UTC"), "2026-11-16T08:00:00Z", NY)).toBe("At 3:00 AM your time (08:00 UTC), only on Monday · next Mon Nov 16, 3:00 AM EST");
    // The viewer's zone is the browser's when none is given.
    vi.stubEnv("TZ", "America/New_York");
    expect(scheduleLine(cron("0 8 * * 1", "UTC"), "2026-11-16T08:00:00Z")).toBe("At 3:00 AM your time (08:00 UTC), only on Monday · next Mon Nov 16, 3:00 AM EST");
  });

  it("reads a Europe/Madrid schedule in a Los Angeles viewer's time, the day before when its days are named", () => {
    const LA = { zone: "America/Los_Angeles" };
    expect(scheduleLine(cron("0 18 * * *", "Europe/Madrid"), "2026-11-12T17:00:00Z", LA)).toBe("At 9:00 AM your time (18:00 Europe/Madrid) · next Thu Nov 12, 9:00 AM PST");
    expect(scheduleLine(cron("30 7 * * 1-5", "Europe/Madrid"), "2026-11-12T06:30:00Z", LA)).toBe("At 10:30 PM your time the day before (07:30 Europe/Madrid), Monday through Friday · next Wed Nov 11, 10:30 PM PST");
    expect(scheduleLine(cron("0 20 * * 1", "UTC"), "2026-11-16T20:00:00Z", { zone: "Asia/Tokyo" })).toBe("At 5:00 AM your time the next day (20:00 UTC), only on Monday · next Tue Nov 17, 5:00 AM GMT+9");
  });

  it("says no parentheses when the schedule is in the viewer's own zone", () => {
    const MADRID = { zone: "Europe/Madrid" };
    expect(scheduleLine(cron("0 8 * * 1", "Europe/Madrid"), "2026-11-16T07:00:00Z", MADRID)).toBe("At 8:00 AM your time, only on Monday · next Mon Nov 16, 8:00 AM CET");
    expect(scheduleLine(cron("0 9-17 * * 1-5", "Europe/Madrid"), "2026-11-12T08:00:00Z", MADRID)).toBe("Every hour, between 09:00 and 17:00, Monday through Friday · next Thu Nov 12, 9:00 AM CET");
  });

  it("reads the hour a clock change gives on each side of it, with the zone's name then", () => {
    // US: summer time starts Mar 8 and ends Nov 1, 2026.
    expect(scheduleLine(cron("0 8 * * 1", "UTC"), "2026-03-02T08:00:00Z", NY)).toBe("At 3:00 AM your time (08:00 UTC), only on Monday · next Mon Mar 2, 3:00 AM EST");
    expect(scheduleLine(cron("0 8 * * 1", "UTC"), "2026-03-09T08:00:00Z", NY)).toBe("At 4:00 AM your time (08:00 UTC), only on Monday · next Mon Mar 9, 4:00 AM EDT");
    expect(scheduleLine(cron("0 8 * * 1", "UTC"), "2026-10-26T08:00:00Z", NY)).toBe("At 4:00 AM your time (08:00 UTC), only on Monday · next Mon Oct 26, 4:00 AM EDT");
    expect(scheduleLine(cron("0 8 * * 1", "UTC"), "2026-11-02T08:00:00Z", NY)).toBe("At 3:00 AM your time (08:00 UTC), only on Monday · next Mon Nov 2, 3:00 AM EST");
    // Europe: summer time ends Oct 25, 2026, a week before the US's.
    const MADRID = { zone: "Europe/Madrid" };
    expect(scheduleLine(cron("0 8 * * 1", "Europe/Madrid"), "2026-10-19T06:00:00Z", MADRID)).toBe("At 8:00 AM your time, only on Monday · next Mon Oct 19, 8:00 AM CEST");
    expect(scheduleLine(cron("0 8 * * 1", "Europe/Madrid"), "2026-10-26T07:00:00Z", MADRID)).toBe("At 8:00 AM your time, only on Monday · next Mon Oct 26, 8:00 AM CET");
    expect(scheduleLine(cron("0 8 * * 1", "Europe/Madrid"), "2026-10-26T07:00:00Z", NY)).toBe("At 3:00 AM your time (08:00 Europe/Madrid), only on Monday · next Mon Oct 26, 3:00 AM EDT");
    // An hour its own zone's clock change skips: 02:30 does not exist in Los Angeles on Mar 8, 2026, and the server runs
    // it at 3:00 AM PDT (10:00Z). Both clocks read the server's instant, never a rebuilt 09:30Z.
    const LA = { zone: "America/Los_Angeles" };
    expect(scheduleLine(cron("30 2 * * *", "America/Los_Angeles"), "2026-03-08T10:00:00Z", LA)).toBe("At 3:00 AM your time · next Sun Mar 8, 3:00 AM PDT");
    expect(scheduleLine(cron("30 2 * * *", "America/Los_Angeles"), "2026-03-08T10:00:00Z", NY)).toBe("At 6:00 AM your time (02:30 America/Los_Angeles) · next Sun Mar 8, 6:00 AM EDT");
    // An hour it repeats: 01:30 in Los Angeles on Nov 1, 2026 is 08:30Z (PDT) and again 09:30Z (PST); the pass the server
    // gives is the one both clocks say.
    expect(scheduleLine(cron("30 1 * * *", "America/Los_Angeles"), "2026-11-01T08:30:00Z", LA)).toBe("At 1:30 AM your time · next Sun Nov 1, 1:30 AM PDT");
    expect(scheduleLine(cron("30 1 * * *", "America/Los_Angeles"), "2026-11-01T09:30:00Z", LA)).toBe("At 1:30 AM your time · next Sun Nov 1, 1:30 AM PST");
    expect(scheduleLine(cron("30 1 * * *", "America/Los_Angeles"), "2026-11-01T08:30:00Z", NY)).toBe("At 3:30 AM your time (01:30 America/Los_Angeles) · next Sun Nov 1, 3:30 AM EST");
    expect(scheduleLine(cron("30 1 * * *", "America/Los_Angeles"), "2026-11-01T09:30:00Z", NY)).toBe("At 4:30 AM your time (01:30 America/Los_Angeles) · next Sun Nov 1, 4:30 AM EST");
    // With no next time, the time is today's.
    expect(scheduleLine(cron("0 8 * * 1", "UTC"), null, { ...NY, now: Date.parse("2026-07-01T00:00:00Z") })).toBe("At 4:00 AM your time (08:00 UTC), only on Monday · no next time");
    expect(scheduleLine(cron("0 8 * * 1", "UTC"), null, { ...NY, now: Date.parse("2026-12-01T00:00:00Z") })).toBe("At 3:00 AM your time (08:00 UTC), only on Monday · no next time");
  });

  it("keeps the words of a line with more than one time, its zone said once", () => {
    expect(scheduleLine(cron("*/15 * * * *", "UTC"), "2026-11-11T13:15:00Z", NY)).toBe("Every 15 minutes (UTC) · next Wed Nov 11, 8:15 AM EST");
    expect(scheduleLine(cron("0 9,17 * * *", "UTC"), "2026-11-11T17:00:00Z", NY)).toBe("At 09:00 and 17:00 (UTC) · next Wed Nov 11, 12:00 PM EST");
    expect(scheduleLine({ kind: "schedule", every_s: 900, start_at: "2026-11-04T00:00:00Z" }, "2026-11-11T13:15:00Z", NY)).toBe("Every 15 minutes · next Wed Nov 11, 8:15 AM EST");
    // One cronstrue can't read stays as it is.
    expect(scheduleLine(cron("not a cron", "UTC"), null, NY)).toBe("Cron not a cron (UTC) · no next time");
  });

  it("says a one time once, and what stands in for its next time", () => {
    const LA = { zone: "America/Los_Angeles" };
    const once: Schedule["source"] = { kind: "schedule", at: "2026-11-05T09:30:00Z" };
    expect(scheduleLine(once, "2026-11-05T09:30:00Z", LA)).toBe("Once, Thu Nov 5, 1:30 AM PST");
    expect(scheduleLine(once, null, LA)).toBe("Once, Thu Nov 5, 1:30 AM PST · no next time");
    expect(scheduleLine(once, null, { ...LA, instead: "Done · ran Nov 5, 1:30 AM" })).toBe("Once, Thu Nov 5, 1:30 AM PST · Done · ran Nov 5, 1:30 AM");
  });

  it("says an interval in its largest whole unit", () => {
    expect([60, 90, 3600, 7200, 5400, 86400].map(span)).toEqual(["minute", "90 seconds", "hour", "2 hours", "90 minutes", "24 hours"]);
  });
});

// The server turns a trigger off itself after a failure streak, or when its source no longer reads (serve's
// trigger.disabled): the trigger says why, not just that it is off.
describe("why a trigger turned itself off", () => {
  // The count that turned it off is the server's threshold (capabilities' failures_to_pause), not the streak now: a
  // failed Run now after the shutdown raises the streak, a successful one resets it, and neither changes why.
  it("says the threshold that turned it off, or that its source can't be read; nothing for one a person paused", () => {
    const off = { at: "2026-11-05T09:00:00Z", reason: "auto_paused" as const };
    expect(disabledWords(trigger({ enabled: false, failures_in_a_row: 5, disabled: off }), 5)).toBe("Turned off after 5 failures in a row.");
    expect(disabledWords(trigger({ enabled: false, failures_in_a_row: 6, disabled: off }), 5)).toBe("Turned off after 5 failures in a row.");
    expect(disabledWords(trigger({ enabled: false, failures_in_a_row: 0, disabled: off }), 5)).toBe("Turned off after 5 failures in a row.");
    expect(disabledWords(trigger({ enabled: false, failures_in_a_row: 6, disabled: off }))).toBe("Turned off after failures in a row.");
    expect(disabledWords(trigger({ enabled: false, disabled: { at: "2026-11-05T09:00:00Z", reason: "source_unreadable", detail: "unknown time zone Mars/Base" } }))).toBe("Turned off: its source can't be read (unknown time zone Mars/Base).");
    expect(disabledWords(trigger({ enabled: false, disabled: { at: "2026-11-05T09:00:00Z", reason: "agent_archived", detail: "Its agent Triage is archived." } }))).toBe("Turned off: Its agent Triage is archived.");
    expect(disabledWords(trigger({ enabled: false, disabled: null }))).toBeNull();
  });
  it("says a person turned it off when the server names that, which comes with no detail", () => {
    expect(disabledWords(trigger({ enabled: false, disabled: { at: "2026-11-05T09:00:00Z", reason: "turned_off_by_person" } }))).toBe("Turned off by a person.");
  });
  it("a wake at rest is told in words, its host's bare code never", () => {
    const rests = (detail: string) => disabledWords(trigger({ enabled: false, disabled: { at: "2026-11-05T09:00:00Z", reason: "wake_rests", detail } }));
    expect(rests("The run is archived: it is not woken.")).toBe("Turned off: The run is archived: it is not woken.");
    expect(rests("wakes_off")).toBe("Turned off: It couldn't be woken.");
    const skipped = { key: "fir_1", by: "schedule", nominal_at: "2026-11-05T09:00:00Z", status: "skipped", reason: "wakes_off" } as unknown as Parameters<typeof firingWords>[0];
    expect(firingWords(skipped, true)).toBe("Skipped: It couldn't be woken.");
    expect(firingWords(skipped)).toBe("Skipped: wakes_off");
  });
  it("a wake put off is not woken yet, whatever its host lacks; another trigger's firing waits for a full server", () => {
    const due = { key: "fir_1", by: "schedule", nominal_at: "2026-11-05T09:00:00Z", status: "due", retry_at: "2026-11-05T09:31:00Z", reason: "wake_not_yet" } as unknown as Parameters<typeof firingWords>[0];
    expect(firingWords(due, true)).toBe("Due: not woken yet, tries again at 09:31 AM");
    expect(firingWords(due)).toBe("Due: the server was full, tries again at 09:31 AM");
  });
});

describe("a schedule's cost cap, in words", () => {
  it("is dollars and cents, and keeps a cap finer than a cent whole", () => {
    expect([2, 0.5, 12.3, 0.005].map(capWords)).toEqual(["$2.00 a run", "$0.50 a run", "$12.30 a run", "$0.005 a run"]);
  });
});

describe("a firing, in words", () => {
  it("says what came of it: its run, why it was skipped, how many times were missed, why it failed, when a due one tries again", () => {
    expect(firingWords(firing({ status: "started", run_id: "r1" }))).toBe("Started");
    expect(firingWords(firing({ status: "skipped", reason: "The last run is still working." }))).toBe("Skipped: The last run is still working.");
    expect(firingWords(firing({ status: "missed", count: 3, reason: "The server was down or its timer late." }))).toBe("Missed 3 times: The server was down or its timer late.");
    expect(firingWords(firing({ status: "missed", count: 1, reason: null }))).toBe("Missed 1 time");
    expect(firingWords(firing({ status: "failed", error: { code: "agent_not_runnable", message: "No model." } }))).toBe("Failed: No model.");
    expect(firingWords(firing({ status: "due", attempts: 2, retry_at: "2026-11-05T09:31:00Z" }))).toBe("Due: the server was full, tries again at 09:31 AM");
    expect(firingWords(firing({ status: "due" }))).toBe("Due");
  });
});

describe("a time typed in the browser", () => {
  it("is the instant that wall time is in the browser's zone, to the second, and reads back as typed", () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    expect(instantOf("2026-11-05T01:30")).toBe("2026-11-05T09:30:00Z");
    expect(instantOf("2026-07-05T01:30")).toBe("2026-07-05T08:30:00Z");
    expect(wallOf("2026-11-05T09:30:00Z")).toBe("2026-11-05T01:30");
    vi.stubEnv("TZ", "UTC");
    expect(instantOf("2026-11-05T09:30")).toBe("2026-11-05T09:30:00Z");
    expect(instantOf("")).toBeNull();
  });
});

describe("a new schedule's zone", () => {
  // As n8n's and Windmill's schedule forms do: the zone a cron line runs in starts as the browser's, and is sent.
  it("starts as the browser's own, and is sent as typed", () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    expect(emptyDraft().timezone).toBe("America/Los_Angeles");
    expect(bodyOf({ ...emptyDraft("triage"), cron: "30 1 * * *", content: "Go.", maxCost: "1" }).body?.source).toEqual({ kind: "schedule", cron: "30 1 * * *", timezone: "America/Los_Angeles" });
  });
});

describe("the instant a one time becomes", () => {
  it("is said in UTC whatever the browser's zone", () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    expect(utcWhen("2026-11-05T09:30:00Z")).toBe("Nov 5, 9:30 AM UTC");
  });
});

describe("the form's body", () => {
  it("is a cron source in its zone, the agent, its input and its cap", () => {
    expect(bodyOf(draft({ name: " nightly triage ", kind: "cron", cron: "30 1 * * *", timezone: "America/Los_Angeles" }))).toEqual({
      body: { name: "nightly triage", enabled: true, source: { kind: "schedule", cron: "30 1 * * *", timezone: "America/Los_Angeles" }, target: { kind: "start_run", agent_id: "triage", input: { content: "Triage last night's issues." }, max_cost_usd: 2 } },
    });
  });
  it("is one time, or every N units from an optional start, as instants in the browser's zone (the zone is a cron line's only)", () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    expect(bodyOf(draft({ kind: "at", at: "2026-11-05T01:30", timezone: "Europe/Paris" })).body?.source).toEqual({ kind: "schedule", at: "2026-11-05T09:30:00Z" });
    vi.stubEnv("TZ", "UTC");
    expect(bodyOf(draft({ kind: "every", every: "5", everyUnit: "minutes" })).body?.source).toEqual({ kind: "schedule", every_s: 300 });
    expect(bodyOf(draft({ kind: "every", every: "2", everyUnit: "hours", startAt: "2026-11-05T09:00" })).body?.source).toEqual({ kind: "schedule", every_s: 7200, start_at: "2026-11-05T09:00:00Z" });
  });
  it("names no name when none is typed, so the server's default holds", () => {
    expect(bodyOf(draft({ kind: "cron", cron: "* * * * *" })).body).not.toHaveProperty("name");
  });
  it("says what is missing or not a number, under the field the server would name, and checks nothing else", () => {
    expect(bodyOf(draft({ kind: "cron", cron: "", agentId: "", content: " ", maxCost: "" })).issues).toEqual({
      "source.cron": "Pick when it runs.", "target.agent_id": "Pick an agent.", "target.input": "Say what each run is asked.", "target.max_cost_usd": "A cost cap is needed: every run a schedule starts is capped.",
    });
    expect(bodyOf(draft({ kind: "every", every: "five", maxCost: "two" })).issues).toEqual({ "source.every_s": "A number is needed.", "target.max_cost_usd": "A number is needed." });
    expect(bodyOf(draft({ kind: "at", at: "" })).issues).toEqual({ "source.at": "A time is needed." });
    // The server's own checks stay the server's: a short interval, a bad cron line, a cap of 0.
    expect(bodyOf(draft({ kind: "every", every: "1", everyUnit: "seconds", maxCost: "0" })).issues).toBeUndefined();
    expect(bodyOf(draft({ kind: "cron", cron: "every day" })).issues).toBeUndefined();
  });
});

describe("a schedule in the form, to edit", () => {
  it("reads back each kind of source, its times in its zone, and its interval in the largest whole unit", () => {
    expect(draftOf(trigger())).toMatchObject({ name: "nightly triage", kind: "cron", cron: "30 1 * * *", timezone: "America/Los_Angeles", agentId: "triage", content: "Triage last night's issues.", maxCost: "2", enabled: true });
    expect(draftOf(trigger({ source: { kind: "schedule", at: "2026-11-05T09:30:00Z" } }))).toMatchObject({ kind: "at", at: "2026-11-05T09:30", timezone: "UTC" });
    expect(draftOf(trigger({ source: { kind: "schedule", every_s: 7200, start_at: "2026-11-05T09:00:00Z" } }))).toMatchObject({ kind: "every", every: "2", everyUnit: "hours", startAt: "2026-11-05T09:00" });
    expect(draftOf(trigger({ source: { kind: "schedule", every_s: 90, start_at: "2026-11-05T09:00:00Z" } }))).toMatchObject({ every: "90", everyUnit: "seconds" });
  });
});

describe("an edit's body", () => {
  // The server starts a schedule again from now whenever an edit names its source, and turns it on or off by `enabled`:
  // an edit sends only what changed, and never `enabled` (Pause and Resume do).
  it("names only the parts that changed, and never enabled", () => {
    const t = trigger({ enabled: false });
    expect(patchOf(t, bodyOf(draftOf(t)).body!)).toEqual({});
    expect(patchOf(t, bodyOf({ ...draftOf(t), name: "nightly" }).body!)).toEqual({ name: "nightly" });
    expect(patchOf(t, bodyOf({ ...draftOf(t), maxCost: "3" }).body!)).toEqual({ target: { kind: "start_run", agent_id: "triage", input: { content: "Triage last night's issues." }, max_cost_usd: 3 } });
    expect(patchOf(t, bodyOf({ ...draftOf(t), cron: "0 2 * * *" }).body!)).toEqual({ source: { kind: "schedule", cron: "0 2 * * *", timezone: "America/Los_Angeles" } });
    const every = trigger({ source: { kind: "schedule", every_s: 300, start_at: "2026-11-05T09:00:00Z" } });
    expect(patchOf(every, bodyOf(draftOf(every)).body!)).toEqual({});
  });
  // The second 1:30 of a fall-back day in Los Angeles (09:30Z) reads as the wall time 01:30, which as typed is the first
  // 1:30 (08:30Z): an edit that leaves the time alone keeps the instant it read, and moves no firing.
  it("keeps a time in a clock change's repeated hour when it is left alone, and reads a changed one as typed", () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    const once = trigger({ source: { kind: "schedule", at: "2027-11-07T09:30:00Z" } });
    expect(patchOf(once, bodyOf({ ...draftOf(once), name: "nightly" }).body!)).toEqual({ name: "nightly" });
    const every = trigger({ source: { kind: "schedule", every_s: 300, start_at: "2027-11-07T09:30:00Z" } });
    expect(patchOf(every, bodyOf({ ...draftOf(every), name: "nightly" }).body!)).toEqual({ name: "nightly" });
    expect(bodyOf({ ...draftOf(once), at: "2027-11-07T02:30" }).body?.source).toEqual({ kind: "schedule", at: "2027-11-07T10:30:00Z" });
  });
});

describe("a 422, by field", () => {
  it("puts each issue the server names under its field, and keeps the rest to say above the form", () => {
    const e = new ClientError(422, "input_invalid", "max_cost_usd is required");
    e.fields = [
      { field: "target.max_cost_usd", reason: "missing", message: "max_cost_usd is required: every run a trigger starts is capped" },
      { field: "target.agent_id", reason: "invalid", message: "the agent flow has no current revision" },
      { field: "source.kind", reason: "not_an_option", message: "source.kind is schedule" },
    ];
    expect(issuesOf(e)).toEqual({
      fields: { "target.max_cost_usd": "max_cost_usd is required: every run a trigger starts is capped", "target.agent_id": "the agent flow has no current revision" },
      rest: ["source.kind is schedule"],
    });
  });
  it("keeps an issue at one of the agent's input fields whole, to say at that field; one at any other part of the input goes under the message", () => {
    const e = new ClientError(422, "input_invalid", "input.company is required");
    e.fields = [
      { field: "target.input.company", reason: "missing", message: "input.company is required" },
      { field: "target.input.topics.1", reason: "wrong_type", message: "input.topics[1] is text" },
      { field: "target.input.other", reason: "not_allowed", message: "input.other is not allowed" },
    ];
    expect(issuesOf(e, ["company", "topics"])).toEqual({ fields: { "target.input": "input.other is not allowed" }, rest: [], input: e.fields.slice(0, 2) });
  });
  it("is the whole message for any other refusal", () => {
    expect(issuesOf(new ClientError(409, "scope_taken", "another trigger listens there"))).toEqual({ fields: {}, rest: ["scope_taken: another trigger listens there"] });
  });
});

// A trigger's run takes its agent's typed input (lib/inputForm.ts): an edit keeps what the form doesn't show of it, and a
// field emptied in the form is left out.
describe("a schedule's typed input", () => {
  const shape = agentInputOf({ type: "object", properties: { company: { type: "string" }, note: { type: "string" }, topics: { type: "array", items: { type: "string" } } }, required: ["company"] });
  const typed = (input: Record<string, unknown>) => trigger({ target: { kind: "start_run", agent_id: "kyb", input, max_cost_usd: 2 } });
  it("reads an input back into its fields, and an edit left alone changes nothing", () => {
    const t = typed({ company: "Acme GmbH", note: "first", topics: ["a", "b"], extra: { deep: 1 } });
    expect(draftOf(t).values).toEqual({ company: "Acme GmbH", note: "first", topics: "a\nb" });
    expect(patchOf(t, bodyOf({ ...draftOf(t), shape }).body!)).toEqual({});
  });
  it("leaves out a field emptied in the form, and keeps what no field shows", () => {
    const t = typed({ company: "Acme GmbH", note: "first", extra: { deep: 1 } });
    const d = draftOf(t);
    expect(patchOf(t, bodyOf({ ...d, shape, values: { ...d.values, note: "" } }).body!).target?.input).toEqual({ company: "Acme GmbH", extra: { deep: 1 }, content: "" });
  });
  // A list's text is one item a line, trimmed, blank items dropped, and an empty optional value is left out: an input
  // rebuilt from fields left alone could differ from the one stored, so a rename alone changed it.
  it("sends a field left alone as stored, though its text would read back as another value", () => {
    const t = typed({ company: "Acme GmbH", note: "", topics: ["a\nb", " c ", ""] });
    const d = draftOf(t);
    expect(patchOf(t, bodyOf({ ...d, shape, name: "renamed" }).body!)).toEqual({ name: "renamed" });
    // Another field edited: the ones left alone still go as stored.
    expect(patchOf(t, bodyOf({ ...d, shape, values: { ...d.values, company: "Beta AG" } }).body!).target?.input).toEqual({ company: "Beta AG", note: "", topics: ["a\nb", " c ", ""], content: "" });
  });
  // A stored value its field can't show (an object where the schema now asks for text) is no field's text, so a
  // required field rebuilt from the form read as "", [] or false and replaced it: a rename alone changed the input.
  it("keeps a stored value its field can't show until that field is edited", () => {
    const strict = agentInputOf({ type: "object", properties: { company: { type: "string" }, topics: { type: "array", items: { type: "string" } }, urgent: { type: "boolean" } }, required: ["company", "topics", "urgent"] });
    const t = typed({ company: { name: "Acme GmbH" }, topics: [{ id: 1 }], urgent: { level: 2 } });
    const d = draftOf(t);
    expect(patchOf(t, bodyOf({ ...d, shape: strict, name: "renamed" }).body!)).toEqual({ name: "renamed" });
    expect(patchOf(t, bodyOf({ ...d, shape: strict, values: { ...d.values, company: "Beta AG" } }).body!).target?.input).toEqual({ company: "Beta AG", topics: [{ id: 1 }], urgent: { level: 2 }, content: "" });
  });
  // A key no field has, with a value a field could show ("external"), is read into the draft's text too: it stays as
  // stored whatever that text says, since no field sends it.
  it("keeps a stored key no field has, though its value reads as text", () => {
    const t = typed({ company: "Acme GmbH", reference: "external", count: 3, active: true });
    const d = draftOf(t);
    expect(patchOf(t, bodyOf({ ...d, shape, name: "renamed" }).body!)).toEqual({ name: "renamed" });
    expect(patchOf(t, bodyOf({ ...d, shape, values: { ...d.values, company: "Beta AG" } }).body!).target?.input).toEqual({ company: "Beta AG", reference: "external", count: 3, active: true, content: "" });
  });
  // The agent's schema can come to require a field its stored input never had: a rename that edits no field must not
  // fill that field in (a required text field read as "").
  it("sends a rename alone when the schema now requires a field the stored input lacks", () => {
    const t = typed({ content: "Check." });
    expect(patchOf(t, bodyOf({ ...draftOf(t), shape, name: "renamed" }).body!)).toEqual({ name: "renamed" });
  });
  // serve adds a trigger's event and its line to input.content only when it is text.
  // serve adds a trigger's event, its line and a schedule's last answer to input.content only when it is text.
  it("sends a blank message as \"\" beside typed fields, a schedule's and an event trigger's, and on an edit that changes the input", () => {
    expect(webhookBodyOf({ ...emptyWebhook(), agentId: "triage", content: "", maxCost: "2", shape, values: { company: "Acme GmbH" } }).body?.target?.input).toEqual({ company: "Acme GmbH", content: "" });
    expect(bodyOf({ ...draft({ content: "", cron: "30 1 * * *" }), shape, values: { company: "Acme GmbH" } }).body?.target?.input).toEqual({ company: "Acme GmbH", content: "" });
    const m = typed({ content: "Check.", company: "Acme GmbH" });
    expect(patchOf(m, bodyOf({ ...draftOf(m), shape, content: "" }).body!).target?.input).toEqual({ content: "", company: "Acme GmbH" });
  });
  // serve counts and names an input's own fields alone against maxProperties and propertyNames, never content (#3803).
  it("takes a schema that limits its keys as fields, the message beside them", () => {
    const fields = { type: "object", required: ["company"], properties: { company: { type: "string" } } };
    for (const limit of [{ maxProperties: 1 }, { propertyNames: { enum: ["company"] } }]) {
      const capped = agentInputOf({ ...fields, ...limit });
      expect(capped.kind).toBe("fields");
      expect(bodyOf({ ...draft({ content: "", cron: "30 1 * * *" }), shape: capped, values: { company: "Acme" } }).body?.target?.input).toEqual({ company: "Acme", content: "" });
    }
  });
  it("sends whole JSON exactly as written, a key its schema caps left out", () => {
    const capped = agentInputOf({ type: "object", required: ["filters"], maxProperties: 1, properties: { filters: { type: "object" }, mode: { anyOf: [{ type: "string" }] } } });
    expect(capped.kind).toBe("json");
    expect(webhookBodyOf({ ...emptyWebhook(), agentId: "triage", maxCost: "2", shape: capped, json: '{"filters": {}}' }).body?.target?.input).toEqual({ filters: {} });
    expect(webhookBodyOf({ ...emptyWebhook(), agentId: "triage", maxCost: "2", shape: capped, json: '{"filters": {}, "content": ""}' }).body?.target?.input).toEqual({ filters: {}, content: "" });
    expect(bodyOf({ ...draft({ cron: "30 1 * * *" }), shape: capped, json: '{"filters": {}}' }).body?.target?.input).toEqual({ filters: {} });
  });
  it("sends an edited message beside fields left alone", () => {
    const t = typed({ content: "Check.", company: "Acme GmbH" });
    expect(patchOf(t, bodyOf({ ...draftOf(t), shape, content: "Recheck." }).body!).target?.input).toEqual({ content: "Recheck.", company: "Acme GmbH" });
  });
  it("needs no message when the schema requires another field, and says a whole input that is no JSON object", () => {
    expect(bodyOf({ ...draft({ content: "", cron: "30 1 * * *" }), shape, values: { company: "Acme GmbH" } }).body?.target?.input).toEqual({ company: "Acme GmbH", content: "" });
    const json = agentInputOf({ type: "object", properties: { filters: { type: "object" } } });
    expect(bodyOf({ ...draft({ cron: "30 1 * * *" }), shape: json, json: "[1]" }).issues).toEqual({ "target.input": "The agent's input is a JSON object: this is not." });
  });
});

describe("a trigger's cost cap, as its page says it", () => {
  it("its own cap; else the agent's default; else none once the agent is read with none; unread, the agent's default", () => {
    expect(capOf(2, 0.5)).toBe(capWords(2));
    expect(capOf(undefined, 0.5)).toBe("Agent's default ($0.50)");
    expect(capOf(undefined, null)).toBe("None");
    expect(capOf(undefined, undefined)).toBe("Agent's default");
  });
  it("a body with an empty cap and no agent default is sent with none: a trigger needs no cap", () => {
    const made = bodyOf(draft({ maxCost: "", cron: "30 1 * * *" }), "optional");
    expect(made.issues).toBeUndefined();
    expect(made.body?.target?.max_cost_usd).toBeUndefined();
  });
});
