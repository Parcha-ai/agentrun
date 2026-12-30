import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { madeRun } from "@/lib/team.fixture";
import { listedWords, stateWords } from "@/lib/runState";
import type { Run } from "@/lib/v2";
import { golden } from "@/share/fixtures/golden";
import { ShareView } from "@/share/ShareView";
import { RunsList } from "./RunsList";

// Three words name every state, so wherever a run is listed its line says which one it is. A list's rows don't say how a
// run's computer stands: of a run that hasn't begun they say that alone, never that it waits for a place.
const made = (over: object) => ({ ...madeRun("r"), pending: undefined, error: null, review: null, ended_at: null, ...over }) as Run;
const queued = made({ status: "queued", state: "working" });

describe("why a listed run stands as its word says", () => {
  it.each([
    ["a row that doesn't name its computer", {}, "It hasn't begun yet."],
    ["one with a desktop, which the server calls starting while it waits too", { computer: { kind: "desktop", provider: "daytona", state: "starting" } }, "It hasn't begun yet."],
    ["one that is known to have no computer", { computer: null }, "Waits for a free place."],
  ])("queued, %s", (_, over, words) => expect(listedWords({ ...queued, ...over } as Run)).toBe(words));
  it("says of every other run what its own page says", () => {
    for (const over of [{ status: "cancelled", state: "idle" }, { status: "paused", state: "idle", kind: "workflow" }, { status: "completed", state: "idle" }, { status: "input_required", state: "idle", pending: { kind: "stopped" } }]) expect(listedWords(made(over))).toBe(stateWords(made(over)));
  });
  it("on the runs list, a run that hasn't begun is not said to wait for a place", () => {
    const html = renderToStaticMarkup(createElement(RunsList, { runs: [queued], agentName: (id: string) => id, onOpen: () => {} })).replaceAll("&#x27;", "'");
    expect(html).toContain("It hasn't begun yet.");
    expect(html).not.toContain("Waits for a free place.");
  });
  it("on a shared run, a cancelled one says so, and a completed one nothing more", () => {
    const shared = (status: string) => renderToStaticMarkup(createElement(ShareView, { bundle: { ...golden, run: { ...golden.run, status: status as "cancelled" } } }));
    expect(shared("cancelled")).toContain("It was cancelled.");
    expect(shared("completed")).not.toContain("It was cancelled.");
  });
});
