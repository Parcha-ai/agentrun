import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { Timeline } from "@/components/Timeline";
import { when } from "@/lib/format";
import type { TimelineRow } from "@/lib/v2";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => { act(() => root?.unmount()); root = undefined; document.body.innerHTML = ""; });

const row = (id: string, seq: number, over: Partial<TimelineRow>): TimelineRow => ({
  id, seq, kind: "tool_use", summary: "", text: null, timestamp: `2026-11-11T10:00:0${seq}Z`, tool_name: null, created_at: "2026-11-11T10:00:00Z", agent_label: null,
  tool_use_id: null, tool_status: null, tool_input_preview: null, tool_result_preview: null, tool_result_size_bytes: null, ...over,
});

const label = "Set a wake for later";
function show(wake?: TimelineRow["wake"], summary = label, refused = false) {
  const tool = { tool_name: "wake", tool_use_id: "c" };
  const rows = [
    row("use", 1, { ...tool, summary: "Setting a wake for later" }),
    row("result", 2, { ...tool, kind: "tool_result", summary, tool_status: refused ? "failed" : "success", ...(refused ? { refused: true } : {}), ...(wake ? { wake } : {}) }),
  ];
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(<Timeline rows={rows} live={false} />));
  return host;
}

describe("Timeline wake step", () => {
  it.each(["2001-01-01T12:00:00Z", "2099-01-01T12:00:00Z"])("shows the time set for %s and the literal reason", (at) => {
    const why = "<b>Check</b> the export";
    const host = show({ why, at });
    expect(host.textContent).toContain(label);
    expect(host.textContent).toContain(`For ${when(at)}: ${why}`);
    expect(host.querySelector("b")).toBeNull();
    expect(host.textContent).not.toMatch(/Waking now|not woken yet/);
  });

  it("links the pull request", () => {
    const host = show({ why: "Review", at: null, pull_request: { repository: "owner/name", number: 12 } });
    expect(host.textContent).toContain("Until PR #12 of owner/name changes: Review");
    expect(host.querySelector("a")?.href).toBe("https://github.com/owner/name/pull/12");
  });

  it.each([["owner/name/extra", 12], ["owner/..", 12], ["owner/name", 1.5]] as const)("leaves %s #%s as text", (repository, number) => {
    const host = show({ why: "Review", at: null, pull_request: { repository, number } });
    expect(host.textContent).toContain(`Until PR #${number} of ${repository} changes: Review`);
    expect(host.querySelector("a")).toBeNull();
  });

  it.each([label, "Read its wakes", "Removed a wake", "Refused to call wake"])("leaves %s alone without wake details", (summary) => {
    const host = show(undefined, summary, summary.startsWith("Refused"));
    expect(host.textContent).toContain(summary);
    expect(host.textContent).not.toMatch(/For |Until /);
  });
});
