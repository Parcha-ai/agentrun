import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ArtifactViewer, listedFiles, paneFolderOf, RunFiles } from "./RunFiles";
import type { RunFile } from "@/lib/v2";

// The file viewer closes as the console's other overlays do: its X, a click on the dimmed backdrop around it, or Escape
// (the browser's cancel of the dialog). A click inside it, or a drag that starts inside and ends outside, keeps it.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const file = { path: "notes/a.md", size_bytes: 2, modified_at: "2026-11-04T20:57:00Z", content_type: "text/markdown; charset=utf-8" } as RunFile;
let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; });

function viewer() {
  const onClose = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(createElement(ArtifactViewer, { file, text: "# A", onClose })));
  const dialog = host.querySelector("dialog")!;
  const press = (target: Element, up: Element = target) => act(() => {
    target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    up.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    // A click goes to the nearest element both the press and the release were in.
    const both = target.contains(up) ? target : up.contains(target) ? up : dialog;
    both.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  return { onClose, dialog, press };
}

describe("ArtifactViewer, closing", () => {
  it("closes on a click on the dimmed backdrop around the file", () => {
    const { onClose, dialog, press } = viewer();
    press(dialog);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes on Escape, the browser's cancel of the dialog", () => {
    const { onClose, dialog } = viewer();
    act(() => { dialog.dispatchEvent(new Event("cancel", { cancelable: true })); });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("stays open on a click inside it: the file, its header, its footer", () => {
    const { onClose, dialog, press } = viewer();
    for (const el of [dialog.querySelector("article")!, dialog.querySelector("header")!, dialog.querySelector("footer")!]) press(el);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("stays open when a selection dragged from inside the file is let go over the backdrop", () => {
    const { onClose, dialog, press } = viewer();
    press(dialog.querySelector("article")!, dialog);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("stays open when a press on the backdrop is let go inside the file", () => {
    const { onClose, dialog, press } = viewer();
    press(dialog, dialog.querySelector("article")!);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("still closes with its X", () => {
    const { onClose, dialog } = viewer();
    act(() => { dialog.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click(); });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

// Rendered or Raw: a Markdown file opens rendered, anything else as its exact text (each line on its own line, in
// monospace), and a toggle switches either one both ways. A run's "Hello, world!\nGoodbye, world!" read as one line in
// Markdown: correct, but surprising without the raw text a click away.
describe("ArtifactViewer, Rendered or Raw", () => {
  const TWO = "Hello, world!\nGoodbye, world!";
  const at = (path: string, content_type: string | null) => ({ path, size_bytes: TWO.length, modified_at: "2026-11-04T20:57:00Z", content_type } as RunFile);
  function open(f: RunFile) {
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(ArtifactViewer, { file: f, text: TWO, onClose: () => {} })));
    const view = () => host.querySelector('[role="radiogroup"][aria-label="View"]');
    const picked = () => view()?.querySelector<HTMLInputElement>("input:checked")?.value;
    const pick = (value: "rendered" | "raw") => act(() => { view()!.querySelector<HTMLInputElement>(`input[value="${value}"]`)!.click(); });
    const raw = () => host.querySelector("dialog pre")?.textContent;
    const rendered = () => host.querySelector("dialog article")?.textContent;
    return { picked, pick, raw, rendered };
  }

  it("opens a text file in Raw: each line on its own line", () => {
    const v = open(at("out/notes.txt", "text/plain; charset=utf-8"));
    expect(v.picked()).toBe("raw");
    expect(v.raw()).toBe(TWO);
    expect(v.rendered()).toBeUndefined();
  });

  it("opens a Markdown file Rendered", () => {
    const v = open(at("hello.md", "text/markdown; charset=utf-8"));
    expect(v.picked()).toBe("rendered");
    expect(v.rendered()).toContain("Hello, world!");
    expect(v.raw()).toBeUndefined();
  });

  it("switches a Markdown file to Raw and back", () => {
    const v = open(at("hello.md", "text/markdown; charset=utf-8"));
    v.pick("raw");
    expect(v.picked()).toBe("raw");
    expect(v.raw()).toBe(TWO);
    v.pick("rendered");
    expect(v.picked()).toBe("rendered");
    expect(v.rendered()).toContain("Goodbye, world!");
    expect(v.raw()).toBeUndefined();
  });

  it("switches a text file to Rendered and back", () => {
    const v = open(at("out/notes.txt", "text/plain"));
    v.pick("rendered");
    expect(v.picked()).toBe("rendered");
    expect(v.rendered()).toContain("Goodbye, world!");
    v.pick("raw");
    expect(v.raw()).toBe(TWO);
  });

  it("offers no toggle for a file it doesn't show", () => {
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(ArtifactViewer, { file: at("photo.png", "image/png"), text: "", onClose: () => {} })));
    expect(host.querySelector('[role="radiogroup"]')).toBeNull();
  });
});

// An image, a video or a sound the run made (a generated card, a clip, a narration) shows in the viewer from the run's
// file route, never read as text; Download fetches that same route as an attachment. With no route it is a download.
describe("ArtifactViewer, media", () => {
  const at = (path: string, content_type: string) => ({ path, size_bytes: 2048, modified_at: "2026-11-20T13:30:00Z", content_type } as RunFile);
  const src = "/v2/runs/run_1/files/media/out";
  function open(f: RunFile, withSrc = true) {
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(ArtifactViewer, { file: f, text: "", onClose: () => {}, ...(withSrc ? { src } : {}) })));
    return host;
  }

  it.each([
    ["media/card.png", "image/png", "img"],
    ["media/clip.mp4", "video/mp4", "video"],
    ["media/voice.mp3", "audio/mpeg", "audio"],
    ["media/clean.flac", "audio/flac", "audio"],
  ] as const)("%s shows as <%s> from its file route, with no toggle and no Copy", (path, type, tag) => {
    const host = open(at(path, type));
    const el = host.querySelector(`dialog ${tag === "video" ? "video" : tag === "audio" ? "audio" : "img"}`) as HTMLMediaElement | HTMLImageElement | null;
    expect(el?.getAttribute("src")).toBe(src);
    if (tag !== "img") expect(el?.hasAttribute("controls")).toBe(true);
    expect(host.querySelector('[role="radiogroup"]')).toBeNull();
    expect([...host.querySelectorAll("button")].find((b) => /Copy/.test(b.textContent ?? ""))?.disabled).toBe(true);
    expect(host.querySelector<HTMLAnchorElement>("dialog a[download]")?.getAttribute("href")).toBe(`${src}?download=1`);
    expect(host.textContent).toContain("2.0 KB");
  });

  it("offers a download only when it has no file route to show it from", () => {
    const host = open(at("media/card.png", "image/png"), false);
    expect(host.querySelector("dialog img")).toBeNull();
    expect(host.textContent).toContain("Download it to open it");
  });
});

// On a phone (375 px) the header's one row can't hold the file's name, the Rendered / Raw toggle, Copy and Download: the
// toggle takes a row of its own below them under the sm breakpoint, so Copy and Download stay on screen.
describe("ArtifactViewer, on a narrow screen", () => {
  const md = { path: "hello.md", size_bytes: 30, modified_at: "2026-11-04T20:57:00Z", content_type: "text/markdown" } as RunFile;
  const header = () => { const html = renderToStaticMarkup(createElement(ArtifactViewer, { file: md, text: "# A", onClose: () => {} })); return html.slice(html.indexOf("<header"), html.indexOf("</header>")); };
  it("lets the header wrap, and gives the toggle a full row of its own, last, below sm", () => {
    const h = header();
    expect(/^<header class="([^"]*)"/.exec(h)![1].split(" ")).toContain("flex-wrap");
    const row = /<div class="([^"]*)"><div class="[^"]*" role="radiogroup" aria-label="View">/.exec(h);
    expect(row?.[1].split(" ")).toEqual(expect.arrayContaining(["basis-full", "order-last", "sm:basis-auto", "sm:order-none"]));
  });
});

// A coding run leaves Python's caches and tool folders beside what it wrote. The Files tab lists what it wrote and keeps
// the rest behind "Show hidden"; whether they show is the page's, so the tab bar's count follows it.
describe("RunFiles, hidden folders", () => {
  const f = (path: string, size_bytes = 100): RunFile => ({ path, size_bytes, content_type: "text/plain", modified_at: "2026-11-03T21:00:00Z" } as RunFile);
  const files = [f("stats.py"), f("__pycache__/stats.cpython-312.pyc"), f(".git/HEAD"), f("test_stats.py"), f("pkg/.pytest_cache/v/x")];
  const open = (list: RunFile[]) => {
    const el = document.body.appendChild(document.createElement("div"));
    root = createRoot(el);
    act(() => root!.render(createElement(Page, { files: list })));
    return el;
  };
  const paths = (el: HTMLElement) => [...el.querySelectorAll("li")].map((li) => li.textContent ?? "");
  const press = (el: HTMLElement, text: string) => act(() => [...el.querySelectorAll("button")].find((b) => b.textContent === text)!.click());

  // The run page: a tab bar whose count is listedFiles of the same state the tab reads.
  function Page({ files }: { files: RunFile[] }) {
    const [showHidden, setShowHidden] = useState(false);
    return createElement("div", null, createElement("nav", { "data-tab": true }, `Files ${listedFiles(files, showHidden).length}`), createElement(RunFiles, { files, onOpen: () => {}, showHidden, onShowHidden: setShowHidden }));
  }
  const tab = (el: HTMLElement) => el.querySelector("[data-tab]")!.textContent;

  it("lists what the run wrote, counts only that, and offers the rest", () => {
    const el = open(files);
    expect(paths(el)).toHaveLength(2);
    expect(el.textContent).not.toContain("__pycache__");
    expect(el.textContent).toContain("2 files");
    expect(el.textContent).toContain("Show 3 hidden");
    expect(tab(el)).toBe("Files 2");
  });

  it("shows them on asking, the tab's count follows, and hides them again", () => {
    const el = open(files);
    press(el, "Show 3 hidden");
    expect(paths(el)).toHaveLength(5);
    expect(el.textContent).toContain("__pycache__/stats.cpython-312.pyc");
    expect(tab(el)).toBe("Files 5");
    press(el, "Hide 3 hidden");
    expect(paths(el)).toHaveLength(2);
    expect(tab(el)).toBe("Files 2");
  });

  it("keeps a dot FILE the run wrote, and offers nothing when nothing is hidden", () => {
    const el = open([f(".env.example"), f("notes.md")]);
    expect(paths(el)).toHaveLength(2);
    expect(el.textContent).not.toMatch(/hidden/);
  });

  it("says how many files the server left out, and why", () => {
    const said = (list: RunFile[], unshown?: number) => renderToStaticMarkup(createElement(RunFiles, { files: list, unshown, onOpen: () => {}, showHidden: false, onShowHidden: () => {} })).replace(/<[^>]+>/g, "").replace(/&#x27;/g, "'");
    expect(said([f("a.md")], 2)).toContain("2 files aren't shown: their names hold a key, or they were made after a key was found in this run's files.");
    expect(said([], 1)).toMatch(/No file of this run is shown\..*1 file isn't shown: its name holds a key/);
    expect(said([f("a.md")])).not.toContain("shown");
  });

  it("says so when every file is in a hidden folder", () => {
    const el = open([f("__pycache__/a.pyc")]);
    expect(el.textContent).toContain("Only files in hidden folders");
    expect(el.textContent).toContain("Show 1 hidden");
  });
});

// A pane run works in its agent's folder (shared by every session of the agent, kept after the run), never in one of the
// run's own, so its Files tab says where its files are instead of "This run wrote no files".
describe("a pane run's empty Files tab", () => {
  const text = (pane?: { name: string; agent: string; folder?: string }, files: RunFile[] = []) =>
    renderToStaticMarkup(createElement(RunFiles, { files, onOpen: () => {}, showHidden: false, onShowHidden: () => {}, pane })).replace(/<[^>]+>/g, "").replace(/&#x27;/g, "'").replace(/\s+/g, " ");

  it("names the agent's folder and the commands that list and read it, with the Workspace page's disk", () => {
    const shown = text({ name: "Codex", agent: "project", folder: "agents/project-b811e9bd87ec6c3d/workspace" });
    expect(shown).toContain("This run is a session in Codex. It works in project's folder, which every session of the agent shares and which stays after the run, so its files are there, not listed here.");
    expect(shown).toContain("agentrun fs ls --under agents/project-b811e9bd87ec6c3d/workspace");
    expect(shown).toContain("agentrun fs cat agents/project-b811e9bd87ec6c3d/workspace/FILE");
    expect(shown).not.toContain("This run wrote no files.");
    expect(renderToStaticMarkup(createElement(RunFiles, { files: [], onOpen: () => {}, showHidden: false, onShowHidden: () => {}, pane: { name: "Codex", agent: "project", folder: "agents/x/workspace" } }))).toContain('href="#/settings/workspace"');
  });

  it("with no workspace disk, says where they are and gives no command", () => {
    const shown = text({ name: "Codex", agent: "project" });
    expect(shown).toContain("This run is a session in Codex. It works in project's folder");
    expect(shown).not.toContain("agentrun fs");
  });

  it("a run that is no pane still says it wrote none, and a pane's listed files still list", () => {
    expect(text()).toContain("This run wrote no files.");
    const listed = text({ name: "Codex", agent: "project", folder: "agents/x/workspace" }, [file]);
    expect(listed).toContain("notes/a.md");
    expect(listed).not.toContain("It works in");
  });
});

// The folder a pane run's files are in: its agent's on the workspace disk, named only while it holds files (a pane that ran
// before the workspace had its disk wrote to its agent's own disk, and the workspace disk's folder holds none of it).
describe("paneFolderOf", () => {
  const disk = (agents: { agent_id: string; folder: string }[] | null) => async () => ({ on: true, workspace_disk: agents && { disk_id: "dsk-0000000000000001", pending: false, folders: [], desk: "desk/AGENTS.md", agents: agents.map((a) => ({ ...a, instructions: `${a.folder}AGENTS.md` })) } }) as never;
  const listing = (seen: string[], n: number) => async (under: string) => (seen.push(under), { files: Array.from({ length: n }, (_, i) => ({ path: `${under}/f${i}`, size_bytes: 1, modified_at: "2026-12-09T00:00:00Z" })), complete: true, truncated: false }) as never;

  it("is the agent's folder + workspace while that folder holds files, listed under it", async () => {
    const seen: string[] = [];
    expect(await paneFolderOf({ workspaceDisk: disk([{ agent_id: "a", folder: "agents/a-1/" }, { agent_id: "b", folder: "agents/b-2/" }]), workspaceDiskFiles: listing(seen, 2) }, "b")).toBe("agents/b-2/workspace");
    expect(seen).toEqual(["agents/b-2/workspace"]);
  });

  it("is null when the folder holds no files, the agent has no folder there, or the workspace has no disk", async () => {
    const seen: string[] = [];
    expect(await paneFolderOf({ workspaceDisk: disk([{ agent_id: "b", folder: "agents/b-2/" }]), workspaceDiskFiles: listing(seen, 0) }, "b")).toBeNull();
    expect(await paneFolderOf({ workspaceDisk: disk([{ agent_id: "a", folder: "agents/a-1/" }]), workspaceDiskFiles: listing(seen, 1) }, "b")).toBeNull();
    expect(await paneFolderOf({ workspaceDisk: disk(null), workspaceDiskFiles: listing(seen, 1) }, "b")).toBeNull();
    expect(seen).toEqual(["agents/b-2/workspace"]);
  });
});
