import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Timeline } from "@/components/Timeline";
import type { RunFile, TimelineRow } from "@/lib/v2";

// A step that saved one of the run's files previews it under its line while the run works: an image, a video or a sound
// drawn from the file's route, any other file (a page, a PDF) a button that opens it in the run's viewer. With no route
// (a share's run) nothing loads, and the step names the file as before.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => { act(() => root?.unmount()); root = undefined; document.body.innerHTML = ""; });

const row = (seq: number, kind: TimelineRow["kind"], summary: string, more: Partial<TimelineRow> = {}): TimelineRow => ({
  id: `row_${seq}`, seq, kind, summary, text: null, timestamp: `2026-12-09T10:00:0${seq}.000Z`, created_at: "2026-12-09T10:00:00.000Z",
  agent_label: null, tool_name: null, tool_use_id: null, tool_status: null, tool_input_preview: null, tool_result_preview: null, tool_result_size_bytes: null, ...more,
});
/** A write call that saved `path`: its call, its result, and the "Saved" phase that folds into its step. */
const saved = (path: string): TimelineRow[] => [
  row(1, "tool_use", `Wrote ${path}`, { tool_name: "write", tool_use_id: "c1", tool_input_preview: path }),
  row(2, "tool_result", `Wrote ${path}: ok`, { tool_name: "write", tool_use_id: "c1", tool_status: "success" }),
  row(3, "phase", `Saved ${path}`, { path }),
];
const file = (path: string): RunFile => ({ path, size_bytes: 10, modified_at: "2026-12-09T10:00:03.000Z" } as RunFile);
const url = (path: string) => `/v2/runs/r1/files/${path}`;

function draw(path: string, props: { files?: RunFile[]; fileUrl?: (path: string) => string | undefined; onOpen?: (file: RunFile) => void } = {}) {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(createElement(Timeline, { rows: saved(path), live: true, files: [file(path)], ...props })));
  return host;
}

describe("Timeline, a saved file's preview", () => {
  it("draws an image from the file's route, held to a thumbnail", () => {
    const host = draw("out/chart.png", { fileUrl: url, onOpen: () => {} });
    const img = host.querySelector("img");
    expect(img?.getAttribute("src")).toBe("/v2/runs/r1/files/out/chart.png");
    expect(img?.className).toContain("max-h-40");
    expect(host.querySelector('[data-testid="saved-preview"]')?.getAttribute("data-kind")).toBe("image");
  });
  it("plays a video with its controls, reading only its length until played", () => {
    const video = draw("clip.mp4", { fileUrl: url }).querySelector("video");
    expect(video?.getAttribute("src")).toBe("/v2/runs/r1/files/clip.mp4");
    expect(video?.hasAttribute("controls")).toBe(true);
    expect(video?.getAttribute("preload")).toBe("metadata");
  });
  it("plays a sound with its controls", () => {
    const audio = draw("voice.mp3", { fileUrl: url }).querySelector("audio");
    expect(audio?.getAttribute("src")).toBe("/v2/runs/r1/files/voice.mp3");
    expect(audio?.hasAttribute("controls")).toBe(true);
  });
  it("makes a page's path a button that opens it in the run's viewer, never a frame in the timeline", () => {
    const onOpen = vi.fn();
    const host = draw("site/index.html", { fileUrl: url, onOpen });
    expect(host.querySelector("iframe")).toBeNull();
    const open = host.querySelector<HTMLButtonElement>('[data-testid="saved-open"]');
    expect(open?.textContent).toContain("saved site/index.html");
    act(() => open!.click());
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ path: "site/index.html" }));
  });
  it("a PDF opens the same way", () => {
    const onOpen = vi.fn();
    const host = draw("report.pdf", { fileUrl: url, onOpen });
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="saved-open"]')!.click());
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ path: "report.pdf" }));
  });
  it("with no route (a share's run) loads nothing and names the file", () => {
    const host = draw("out/chart.png", { onOpen: () => {} });
    expect(host.querySelector("img, video, audio, iframe")).toBeNull();
    expect(host.querySelector('[data-testid="saved-open"]')).toBeNull();
    expect(host.textContent).toContain("saved out/chart.png");
  });
  it("a file not among the run's files yet loads nothing", () => {
    const host = draw("out/chart.png", { fileUrl: url, files: [] });
    expect(host.querySelector("img")).toBeNull();
    expect(host.textContent).toContain("saved out/chart.png");
  });
});

// Catches a step that saved `./out/chart.png` (listed as `out/chart.png`) drawing no preview, and a path outside the
// workspace that shares the listed file's name drawing it.
describe("Timeline, a saved path in another spelling", () => {
  it("previews a file saved as ./out/chart.png or out/./chart.png from its listed path", () => {
    for (const spelled of ["./out/chart.png", "out/./chart.png", "out//chart.png", "out/tmp/../chart.png"]) {
      const host = draw(spelled, { files: [file("out/chart.png")], fileUrl: url, onOpen: () => {} });
      expect(host.querySelector("img")?.getAttribute("src")).toBe("/v2/runs/r1/files/out/chart.png");
      act(() => root?.unmount()); root = undefined; document.body.innerHTML = "";
    }
  });
  it("previews nothing for a path outside the workspace that names a listed file", () => {
    for (const spelled of ["../out/chart.png", "/out/chart.png", "https://cdn.example/out/chart.png", "out\\chart.png"]) {
      const host = draw(spelled, { files: [file("out/chart.png")], fileUrl: url, onOpen: () => {} });
      expect(host.querySelector('[data-testid="saved-preview"]')).toBeNull();
      expect(host.querySelector("img")).toBeNull();
      act(() => root?.unmount()); root = undefined; document.body.innerHTML = "";
    }
  });
});

describe("Timeline, an answer opened", () => {
  const answer = "![chart](sandbox:/workspace/chart.png)";
  const opened = (props: { fileUrl?: typeof url; shared?: boolean }) => {
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(Timeline, { rows: [row(1, "final_answer", "A chart", { text: answer })], live: false, files: [file("chart.png")], onOpen: () => {}, ...props })));
    if (!host.querySelector("article")) act(() => host.querySelector<HTMLButtonElement>("li button")!.click());
    return host.querySelector("article")!;
  };
  it("draws the run's image from its route, as the Report does", () => {
    expect(opened({ fileUrl: url }).querySelector("img")?.getAttribute("src")).toBe("/v2/runs/r1/files/chart.png");
  });
  it("loads nothing on a shared run's page", () => {
    const article = opened({ fileUrl: url, shared: true });
    expect(article.querySelector("img, button")).toBeNull();
    expect(article.textContent?.trim()).toBe("chart");
  });
});
