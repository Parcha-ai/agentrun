import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IMAGE_TYPES } from "@/components/ArtifactView";
import { ArtifactViewer } from "@/components/RunFiles";
import { RunResult } from "@/components/RunResult";
import { embedKind, FRAME_CSP, framedPage, pageAsset, problemWords } from "@/lib/artifact";
import { markdown } from "@/lib/format";
import type { Run, RunFile } from "@/lib/v2";

// A run's main artifact (serve's result.artifact, artifact/1): the Report tab shows it first, by its kind, and a file
// the report embeds draws inline. A run's own HTML is shown in a frame that allows nothing (an opaque origin, no script)
// under a policy that fetches and sends nothing.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; vi.unstubAllGlobals(); });

const file = (path: string, content_type: string | null, size_bytes = 12): RunFile => ({ path, size_bytes, modified_at: "2026-12-09T12:00:00.000Z", content_type });
const fileUrl = (path: string) => `/v2/runs/r1/files/${path}`;
const completed = (artifact: unknown, final_answer = "Done.") => ({ kind: "agentic", status: "completed", state: "idle", result: { output: null, final_answer, artifact } }) as unknown as Run;

describe("lib/artifact", () => {
  it("draws a file by its extension; never an SVG as an image", () => {
    expect(["a.png", "v.MP4", "s.mp3", "site/index.html", "d.pdf", "deck.pptx", "i.svg"].map(embedKind)).toEqual(["image", "video", "audio", "html", "pdf", "file", "file"]);
  });

  it("plays every audio file the server serves inline: FLAC, AAC and Opus too", () => {
    expect(["clean.flac", "SFX.AAC", "voice.opus", "voice.ogg", "a.wav", "a.m4a"].map(embedKind)).toEqual(["audio", "audio", "audio", "audio", "audio", "audio"]);
    expect(["clean.flac", "sfx.aac", "voice.opus"].map((path) => IMAGE_TYPES[path.split(".").pop()!])).toEqual(["audio/flac", "audio/aac", "audio/ogg"]);
  });

  it("says why a named main artifact is not shown", () => {
    expect(problemWords({ code: "missing", field: "video_path", path: "media/launch.mp4" })).toBe("The run named media/launch.mp4 (its video_path) as its result, but it isn't in the run's files.");
    expect(problemWords({ code: "unset", field: "video_path", path: null })).toBe("The run named its video_path as its result, but left it empty.");
  });

  it("resolves a page's relative reference to a run file, from the page's folder, and nothing else", () => {
    const paths = ["site/style.css", "site/img/logo.png", "shared/app.js"];
    expect(pageAsset("style.css", "site", paths)).toBe("site/style.css");
    expect(pageAsset("./img/logo.png", "site", paths)).toBe("site/img/logo.png");
    expect(pageAsset("../shared/app.js", "site", paths)).toBe("shared/app.js");
    for (const ref of ["/v2/runs/r1/files/site/style.css", "https://cdn.example/x.js", "data:text/javascript,1", "#top", "missing.css", "../../etc/passwd"]) expect(pageAsset(ref, "site", paths), ref).toBeNull();
  });

  it("frames a page: its policy first, its run-file assets read in, everything that reaches out dropped", async () => {
    const html = `<html><head><base href="https://evil.example/"><meta http-equiv="refresh" content="0;url=https://evil.example"><link rel="stylesheet" href="style.css"><link rel="stylesheet" href="https://cdn.example/x.css"><script src="app.js"></script><script src="https://cdn.example/x.js"></script></head>
      <body><img src="logo.png"><img src="https://evil.example/pixel.gif"><iframe src="https://evil.example"></iframe><form action="https://evil.example"><button formaction="https://evil.example">go</button></form><a href="https://evil.example">out</a><a href="#part">in</a><script>window.ok = 1</script></body></html>`;
    const asset = vi.fn(async (path: string, as: "text" | "data") => (as === "text" ? `/* ${path} */` : "data:image/png;base64,AAAA"));
    const framed = await framedPage(html, "site", ["site/style.css", "site/app.js", "site/logo.png"], asset);
    const doc = new DOMParser().parseFromString(framed, "text/html");
    expect(doc.head.firstElementChild?.getAttribute("http-equiv")).toBe("Content-Security-Policy");
    expect(doc.head.firstElementChild?.getAttribute("content")).toBe(FRAME_CSP);
    expect(FRAME_CSP).toContain("connect-src 'none'");
    expect(doc.querySelectorAll("base, iframe, meta[http-equiv='refresh'], link").length).toBe(0);
    expect([...doc.querySelectorAll("style")].map((s) => s.textContent)).toEqual(["/* site/style.css */"]);
    expect(doc.querySelectorAll("script").length).toBe(0);
    expect(FRAME_CSP).toContain("script-src 'none'");
    expect([...doc.querySelectorAll("img")].map((i) => i.getAttribute("src"))).toEqual(["data:image/png;base64,AAAA", null]);
    expect(doc.querySelector("form")?.hasAttribute("action")).toBe(false);
    expect(doc.querySelector("button")?.hasAttribute("formaction")).toBe(false);
    expect([...doc.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual([null, "#part"]);
    expect(asset.mock.calls.map(([path]) => path).sort()).toEqual(["site/logo.png", "site/style.css"]);
  });
});

describe("lib/artifact framedPage, what a page reads in", () => {
  const data = (text: string) => `data:image/png;base64,${btoa(text)}`;

  it("a page's scripts are taken out, its own and its files', and none of their files is read; what follows them stays", async () => {
    const asset = vi.fn(async () => "window.x = 1");
    const framed = await framedPage('<script src="app.js"></script><script>const c = "</scr" + "ipt>";</script><p id="after">after</p><noscript><p id="fallback">static</p></noscript>', "", ["app.js"], asset);
    const doc = new DOMParser().parseFromString(framed, "text/html");
    expect(doc.querySelectorAll("script").length).toBe(0);
    expect(asset).not.toHaveBeenCalled();
    expect(doc.getElementById("after")?.textContent).toBe("after");
  });

  it("a stylesheet's url()s are read from its own folder; a page's <style> from the page's; @import and remote ones go", async () => {
    const files: Record<string, string> = { "site/css/main.css": 'body { background: url("../images/chart.png") } .a { background: url(https://cdn.example/x.png) } @import "other.css"; .b::after { content: "</style>" }', "site/images/chart.png": "PNG", "site/logo.png": "LOGO" };
    const framed = await framedPage('<link rel="stylesheet" href="css/main.css"><style>.c { background: url(logo.png) }</style>', "site", Object.keys(files), async (path, as) => (as === "text" ? files[path] : data(files[path]!)));
    const doc = new DOMParser().parseFromString(framed, "text/html");
    const styles = [...doc.querySelectorAll("style")].map((style) => style.textContent ?? "");
    expect(styles).toHaveLength(2);
    expect(styles.join("\n")).toContain(`url("${data("LOGO")}")`);
    const linked = styles.find((text) => text.includes("body"))!;
    expect(linked).toContain(`url("${data("PNG")}")`);
    expect(linked).toContain('url("")');
    expect(linked).not.toContain("@import");
    expect(linked).toContain("<\\/style>");
  });
});

describe("a report's embedded run files", () => {
  const linked = { paths: ["media/launch.mp4", "media/voice.mp3", "media/poster.png", "site/index.html"], url: fileUrl };

  it("an image draws from its route, a video and a sound play from it, a page is a button that opens it", () => {
    const html = markdown("![The cut](media/launch.mp4)\n\n![Voice](media/voice.mp3)\n\n![Poster](media/poster.png)\n\n![The site](site/index.html)\n\n![remote](https://cdn.example/x.png)", linked);
    const doc = new DOMParser().parseFromString(html, "text/html");
    const video = doc.querySelector("video");
    expect([video?.getAttribute("src"), video?.hasAttribute("controls"), video?.getAttribute("aria-label")]).toEqual(["/v2/runs/r1/files/media/launch.mp4", true, "The cut"]);
    expect(doc.querySelector("audio")?.getAttribute("src")).toBe("/v2/runs/r1/files/media/voice.mp3");
    expect([...doc.querySelectorAll("img")].map((i) => i.getAttribute("src"))).toEqual(["/v2/runs/r1/files/media/poster.png", "https://cdn.example/x.png"]);
    const open = doc.querySelector("button[data-run-file]");
    expect([open?.getAttribute("data-run-file"), open?.textContent]).toEqual(["site/index.html", "The site"]);
  });

  it("a FLAC a report embeds plays from its route", () => {
    const doc = new DOMParser().parseFromString(markdown("![Cleaned](media/clean.flac)", { paths: ["media/clean.flac"], url: fileUrl }), "text/html");
    expect([doc.querySelector("audio")?.getAttribute("src"), doc.querySelector("audio")?.hasAttribute("controls")]).toEqual(["/v2/runs/r1/files/media/clean.flac", true]);
  });

  it("with no file route (a share), nothing loads: a shared report draws no image", () => {
    const html = markdown("![The cut](media/launch.mp4)", { paths: [], images: false });
    expect(html).not.toContain("<video");
    expect(html).not.toContain("src=");
  });
});

describe("RunResult's main artifact", () => {
  const files = [file("media/launch.mp4", "video/mp4", 4_821_331), file("media/clip-1.mp4", "video/mp4"), file("site/index.html", "text/html; charset=utf-8"), file("deck.pptx", null)];

  it("a video named as the result plays first, with the report under it; the intermediate clips are not shown", () => {
    const run = completed({ main: { kind: "video", path: "media/launch.mp4", content_type: "video/mp4", size_bytes: 4_821_331, field: "video_path", title: "Launch video" }, embeds: [], problem: null }, "The cut is ready.");
    const html = renderToStaticMarkup(<RunResult run={run} rows={[]} files={files} onOpen={() => {}} fileUrl={fileUrl} />);
    expect(html).toMatch(/<video[^>]*src="\/v2\/runs\/r1\/files\/media\/launch.mp4"/);
    expect(html).toContain("Launch video");
    expect(html).not.toContain("clip-1");
    expect(html.indexOf("data-testid=\"main-artifact\"")).toBeLessThan(html.indexOf("The cut is ready."));
  });

  it("a report that embeds the main file shows it once: above the report, never again inside it", () => {
    const run = completed({ main: { kind: "video", path: "media/launch.mp4", field: "video_path", title: "Launch video" }, embeds: ["media/launch.mp4"], problem: null }, "![Launch video](media/launch.mp4)\n\nThe script.");
    const html = renderToStaticMarkup(<RunResult run={run} rows={[]} files={files} onOpen={() => {}} fileUrl={fileUrl} />);
    expect(html.match(/<video/g)).toHaveLength(1);
    expect(html).toContain("The script.");
  });

  it("a problem says why, and no file is drawn in its place", () => {
    const run = completed({ main: null, embeds: [], problem: { code: "missing", field: "video_path", path: "media/launch.mp4" } });
    const html = renderToStaticMarkup(<RunResult run={run} rows={[]} files={files} fileUrl={fileUrl} />);
    expect(html).toContain("isn&#x27;t in the run&#x27;s files");
    expect(html).not.toContain("<video");
  });

  it("a report as the result, or a run with no artifact field, reads as it did", () => {
    const report = renderToStaticMarkup(<RunResult run={completed({ main: { kind: "report", field: "final_answer" }, embeds: [], problem: null }, "# Done")} rows={[]} />);
    const before = renderToStaticMarkup(<RunResult run={completed(undefined, "# Done")} rows={[]} />);
    expect(report).not.toContain("main-artifact");
    expect(before).toContain("Done");
  });

  it("a deck is a card: open it, or download it", () => {
    const run = completed({ main: { kind: "slides", path: "deck.pptx", field: "deck_path", title: "Deck" }, embeds: [], problem: null });
    const html = renderToStaticMarkup(<RunResult run={run} rows={[]} files={files} onOpen={() => {}} fileUrl={fileUrl} />);
    expect(html).toContain("data-testid=\"artifact-card\"");
    expect(html).toContain("/v2/runs/r1/files/deck.pptx?download=1");
  });

  it("a page is shown through the frame page (which alone runs script), sent its page once the frame is ready", async () => {
    const run = completed({ main: { kind: "html", path: "site/index.html", content_type: "text/html; charset=utf-8", field: "artifact", title: "index.html" }, embeds: [], problem: null });
    const readFile = vi.fn(async () => "<html><body><h1>Hi</h1><script>document.title='x'</script></body></html>");
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => { root!.render(createElement(RunResult, { run, rows: [], files, readFile, fileUrl })); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    const frame = host.querySelector("iframe[data-testid='artifact-frame']") as HTMLIFrameElement;
    expect(frame).not.toBeNull();
    expect([frame.getAttribute("sandbox"), frame.getAttribute("src"), frame.getAttribute("referrerpolicy")]).toEqual(["allow-scripts", "/artifact-frame.html", "no-referrer"]);
    expect(frame.getAttribute("sandbox")).not.toContain("allow-same-origin");
    const sent = vi.fn();
    Object.defineProperty(frame, "contentWindow", { value: { postMessage: sent } });
    await act(async () => { window.dispatchEvent(new MessageEvent("message", { data: { type: "agentrun-artifact-ready" }, source: frame.contentWindow as Window })); });
    expect(sent).toHaveBeenCalledTimes(1);
    const [message] = sent.mock.calls[0]!;
    expect(message.type).toBe("agentrun-artifact-page");
    expect(message.html).toContain(FRAME_CSP);
    expect(message.html).toContain("<h1>Hi</h1>");
    // A message from anything but its own frame sends nothing.
    await act(async () => { window.dispatchEvent(new MessageEvent("message", { data: { type: "agentrun-artifact-ready" }, source: window })); });
    expect(sent).toHaveBeenCalledTimes(1);
  });
});

describe("a page that can't be read", () => {
  it("says why where the page would be, with its card under it", async () => {
    const files = [file("site/index.html", "text/html; charset=utf-8", 400_000)];
    const run = completed({ main: { kind: "html", path: "site/index.html", field: "artifact" }, embeds: [], problem: null });
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    const readFile = vi.fn(async () => { throw new Error("too large to cut"); });
    await act(async () => { root!.render(createElement(RunResult, { run, rows: [], files, readFile, fileUrl, onOpen: () => {} })); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(host.querySelector("[data-testid='artifact-unread']")?.textContent).toContain("could not be read");
    expect(host.querySelector("[data-testid='artifact-card']")).not.toBeNull();
    expect(host.querySelector("iframe")).toBeNull();
  });
});

describe("the file viewer", () => {
  it("opens a page Rendered, in its sandboxed frame, when the run's files can be read; Raw shows its text", async () => {
    const page = file("site/index.html", "text/html; charset=utf-8");
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    const reads = { files: [page], readFile: vi.fn(async () => ""), fileUrl };
    await act(async () => { root!.render(createElement(ArtifactViewer, { file: page, text: "<h1>Hi</h1>", onClose: () => {}, files: [page], reads })); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(host.querySelector("iframe[data-testid='artifact-frame']")?.getAttribute("sandbox")).toBe("allow-scripts");
    const raw = [...host.querySelectorAll("input[name='file-view']")].find((i) => (i as HTMLInputElement).value === "raw") as HTMLInputElement;
    await act(async () => { raw.click(); });
    expect(host.querySelector("iframe")).toBeNull();
    expect(host.querySelector("pre")?.textContent).toBe("<h1>Hi</h1>");
  });
});
