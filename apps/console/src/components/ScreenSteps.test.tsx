import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RunLiveSteps } from "@/components/ScreenSteps";
import type { TimelineRow } from "@/lib/v2";

const row = (over: Partial<TimelineRow>): TimelineRow => ({
  id: "1", seq: 1, kind: "tool_result", summary: "Ran `make`", text: null, timestamp: "2026-11-01T00:00:00Z", created_at: "2026-11-01T00:00:00Z", agent_label: null,
  tool_name: "bash", tool_use_id: null, tool_status: "failed", tool_input_preview: null, tool_result_preview: null, tool_result_size_bytes: null, ...over,
});
const red = (over: Partial<TimelineRow>) => renderToStaticMarkup(<RunLiveSteps rows={[row(over)]} working={false} />).includes("text-destructive-text");

describe("the steps beside a run's screen", () => {
  it("draw only a call that failed in red: never one that was stopped, denied by a person or refused by a rule", () => {
    expect({
      stopped: red({ interrupted: true }), closedWithRun: red({ interrupted: true, tool_status: null }),
      denied: red({ refused: true, tool_status: null }), refused: red({ refused: true }), failed: red({}),
    }).toEqual({ stopped: false, closedWithRun: false, denied: false, refused: false, failed: true });
  });
});
