import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { RunDetail } from "@/components/RunDetail";
import { messageFeatures } from "@/fixtures";
import type { Run } from "@/lib/v2";

// A run's page says a review's reason: under "Needs review" on a completed run, and on a failed one that kept a review
// (its `x-landed` call never landed) without calling it that.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => { act(() => root?.unmount()); root = undefined; document.body.innerHTML = ""; });

const run = (status: "completed" | "failed"): Run => ({ sha: null, updated_at: "2026-11-11T00:00:00Z", poll_after_ms: 0, place: { mode: "runner" }, learning_work: { state: "none", runs: [], ended_at: null, deadline_at: null },
  run_id: "run-u", agent_id: "reviewer", agent_version: 1, revision: "rv1", kind: "agentic", status, state: "idle", title: "A change",
  created_at: "2026-11-11T10:00:00Z", ended_at: "2026-11-11T10:00:09Z", result: null, error: status === "failed" ? { code: "run_failed", message: "the provider failed", retryable: false } : null,
  review: { kind: "not_landed", node: null, reason: "The review was never posted.", at: "2026-11-11T10:00:09Z" },
  cost: { usd: null, basis: "estimate", charge_state: null, cap_usd: null }, archived_at: null, learning: null,
});

function open(r: Run) {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(createElement(RunDetail, { run: r, agentName: "Reviewer", messages: messageFeatures, harnessSteers: true, rows: [], files: [], tab: "report" })));
  return host;
}

describe("a run's page, its review", () => {
  it.each([["completed", "Needs review"], ["failed", "Review"]] as const)("a %s run shows the reason under %s", (status, label) => {
    const section = open(run(status)).querySelector(`section[aria-label="${label}"]`);
    expect(section?.textContent).toContain("The review was never posted.");
  });
});
