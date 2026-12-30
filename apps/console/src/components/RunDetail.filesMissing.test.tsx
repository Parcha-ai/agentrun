import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { RunDetail } from "@/components/RunDetail";
import { messageFeatures, runFixture } from "@/fixtures";
import { when } from "@/lib/format";
import type { Run } from "@/lib/v2";
import { golden } from "@/share/fixtures/golden";
import { ShareView } from "@/share/ShareView";
import exported from "../../../../packages/serve/src/run-export.ts?raw";

// The last copy of a run's files out of its computer did not land (`folder_sync_failed`): the run's own page says so
// wherever its files or its answer are read, however the run ended. A shared run says nothing of it.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => { act(() => root?.unmount()); root = undefined; document.body.innerHTML = ""; });

const failed = { reason: "timeout" as const, message: "The run's final sync did not finish within 45 s, so files written in its computer since the last sync may be missing from the run's folder.", at: "2026-11-05T09:01:03Z" };
const notice = '[aria-label="Files may be missing"]';
function mount(node: React.ReactElement) {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(node));
  return host;
}

describe("a run whose last files could not be saved", () => {
  const page = (name: string, tab: "report" | "timeline" | "files", over: Partial<Run>) => {
    const f = runFixture(name);
    return mount(createElement(RunDetail, { run: { ...f.run, ...over }, agentName: f.agentName, messages: messageFeatures, harnessSteers: true, rows: f.page.rows, files: f.files, tab }));
  };
  it.each([
    ["completed", "run.with-files", "report"], ["completed", "run.with-files", "files"], ["completed", "run.with-files", "timeline"],
    ["cancelled", "run.cancelled.idle.1", "files"],
  ] as const)("is said on the page of a %s run (%s), on its %s tab, once", (status, name, tab) => {
    const host = page(name, tab, { folder_sync_failed: failed });
    expect(runFixture(name).run.status).toBe(status);
    expect([...host.querySelectorAll(notice)].map((n) => n.textContent)).toEqual([expect.stringContaining(failed.message)]);
    // Its time in the page's own form, as the header's.
    expect(host.querySelector(`${notice} .font-mono`)?.textContent).toBe(when(failed.at));
  });
  it("is not said of a run whose files were saved", () => {
    expect(page("run.with-files", "files", { folder_sync_failed: undefined }).querySelector(notice)).toBeNull();
  });
  it("is not in a shared run: the export's list of fields has no such field, and the shared page shows no notice", () => {
    const fields = exported.match(/SHARE_RUN_FIELDS = \[([^\]]*)\]/)?.[1];
    expect(fields).toContain('"status"');
    expect(fields).not.toContain("folder_sync_failed");
    const host = mount(createElement(ShareView, { bundle: { ...golden, run: { ...golden.run, folder_sync_failed: failed } } }));
    expect(host.querySelector("h1")?.textContent).toBe(golden.run.title);
    expect(host.textContent).not.toContain(failed.message);
  });
});
