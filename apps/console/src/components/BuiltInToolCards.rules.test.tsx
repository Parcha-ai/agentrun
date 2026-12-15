import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { BuiltInToolCards } from "./BuiltInToolCards";
import { toolOffers } from "@/lib/agentForm";
import type { Place } from "@/lib/place";

// QA: a card states every rule that keeps its tool off here, together (it once stated one rule at a time). The browser
// runs in every place, a box's included (it stays on the server beside the box): only its harness rule can keep it off.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => { act(() => root?.unmount()); root = undefined; document.body.innerHTML = ""; });

const offers = toolOffers([
  { name: "browser", available: true, summary: "Drive a hosted browser.", blurb: "Browse the web", harnesses: ["pi"] },
  { name: "bash", available: true, summary: "Run a bash command in the run's box.", blurb: "Run shell commands", harnesses: ["pi", "claude-agent"], sandbox_only: true },
  { name: "read", available: true, summary: "Read a file.", harnesses: ["pi", "claude-agent"] },
]);
const DOCKER: Place = { mode: "sandbox", box: "docker" } as Place;
const RUNNER: Place = { mode: "runner" } as Place;

/** The browser card's tag for `harness` on an agent whose place is `place`: its words, and the reason in full (its title,
 *  which a card sets only when the tag hides some of it, else the tag's own words). */
function browserTag(harness: string, place: Place) {
  const host = document.body.appendChild(document.createElement("ul"));
  root = createRoot(host);
  act(() => root!.render(createElement(BuiltInToolCards, { shown: offers, offers, tools: [], harness, place, places: null, runnerShell: new Set<string>(), onChange: () => {} })));
  const tag = host.querySelector('input[value="browser"]')!.closest("li")!.querySelector("[data-tag]");
  const out = { text: tag?.textContent ?? null, why: tag?.getAttribute("title") ?? tag?.textContent ?? null };
  act(() => root?.unmount());
  root = undefined;
  host.remove();
  return out;
}

describe("a built-in tool's card", () => {
  it("keeps no runner-only mark: a served offer is read for what it says, and no tool says it runs on the server alone", () => {
    expect(offers.map((t) => [t.name, "runner_only" in t])).toEqual([["browser", false], ["bash", false], ["read", false]]);
  });

  it("on Claude in a box, states only the harness rule: the box is no reason to keep the browser off", () => {
    expect(browserTag("claude-agent", DOCKER).why).toBe("Runs on Pi here, not on Claude");
  });

  it("on pi in a box, says nothing: the browser runs beside the box (before, it was tagged Server-only)", () => {
    expect(browserTag("pi", DOCKER)).toEqual({ text: null, why: null });
  });

  it("on Claude on the runner, says only the harness rule; on pi on the runner, nothing", () => {
    expect(browserTag("claude-agent", RUNNER).why).toBe("Runs on Pi here, not on Claude");
    expect(browserTag("pi", RUNNER)).toEqual({ text: null, why: null });
  });
});
