import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { RunDetail } from "@/components/RunDetail";
import { messageFeatures } from "@/fixtures";
import { when } from "@/lib/format";
import type { Run } from "@/lib/v2";

// A run's page names each message its run's read lists as not taken (`refused_messages`): the server's words and the id.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => { act(() => root?.unmount()); root = undefined; document.body.innerHTML = ""; });

const run = (refused_messages?: Run["refused_messages"]): Run => ({ sha: null, updated_at: "2026-11-11T00:00:00Z", poll_after_ms: 0, place: { mode: "runner" }, learning_work: { state: "none", runs: [], ended_at: null, deadline_at: null },
  run_id: "run-u", agent_id: "refunds", agent_version: 1, revision: "rv1", kind: "agentic", status: "completed", state: "idle", title: "allbirds.com",
  created_at: "2026-11-11T10:00:00Z", ended_at: "2026-11-11T10:00:09Z", result: null, error: null, cost: { usd: null, basis: "estimate", charge_state: null, cap_usd: null }, archived_at: null, learning: null,
  ...(refused_messages ? { refused_messages } : {}),
});

function open(r: Run) {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(createElement(RunDetail, { run: r, agentName: "Refund policy finder", messages: messageFeatures, harnessSteers: true, rows: [], files: [], tab: "report" })));
  return host.querySelector('section[aria-label="Messages not taken"]');
}

describe("a run's page, the messages its run did not take", () => {
  it("names each one, with the server's words and its id", () => {
    const items = [...open(run([
      { message_id: "m-1", reason: "The run was stopped, so it did not run.", refused_at: "2026-11-11T10:00:10Z" },
      { message_id: "m-2", reason: "It is not known whether it ran.", refused_at: "2026-11-11T10:00:11Z" },
    ]))!.querySelectorAll("li")].map((item) => item.textContent);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatch(/The run was stopped, so it did not run\..*m-1/);
    expect(items[1]).toMatch(/It is not known whether it ran\..*m-2/);
    expect(items[1]).toMatch(new RegExp(`${when("2026-11-11T10:00:11Z")}$`));
  });

  it("shows the words of one a stop withdrew, to be sent again", () => {
    const section = open(run([{ message_id: "m-1", reason: "The run was stopped, so it did not run.", content: "The north room.", refused_at: "2026-11-11T10:00:10Z" }]))!;
    expect(section.textContent).toMatch(/so it did not run\..*The north room\..*m-1/);
  });

  it("shows only the reason, message id and time for a withdrawn device answer", () => {
    const message = { message_id: "m-1", reason: "The run was stopped, so it did not run.", refused_at: "2026-11-11T10:00:10Z" };
    const item = open(run([message]))!.querySelector("li")!;
    expect(item.textContent).toBe(`${message.reason}Message ${message.message_id}, ${when(message.refused_at)}`);
  });

  it.each([["none", []], ["no list, from an older server", undefined]])("says nothing with %s", (_, refused) => {
    expect(open(run(refused))).toBeNull();
  });
});
