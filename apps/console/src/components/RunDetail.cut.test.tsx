import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { RunDetail } from "./RunDetail";
import { messageFeatures, runFixture } from "@/fixtures";
import { createClient } from "@/lib/client";
import type { Run, RunFile } from "@/lib/v2";

// A run's file holds what the run wrote in its box: a held value it repeated is there whole, or in pieces a reader joins
// (a split literal, one piece a line). The file viewer shows a text file as the run's cut read serves it (`?cut=run`),
// as a share's export and a grader read it, never the raw bytes: a piece a reader joins is cut there, and a file the cut
// read withholds says so. The viewer's Download stays the raw bytes, from the file's own route: the owner's explicit act.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; });

const [HEAD, REST] = ["Kq7Vb2Lx9Tn4", "Rw8Hc3Jm6Pz1"];
const PIECES = [HEAD, REST, HEAD.slice(0, 6), REST.slice(-6)];
/** Each file's raw bytes, and what the run's cut read answers for it: its cut text, or a refusal's status. */
const FILES: Record<string, { raw: string; cut: string | number }> = {
  "said.txt": { raw: `const a = "${HEAD}";\nconst b = "${REST}";\n`, cut: "[redacted]" },
  "whole.txt": { raw: `x ${HEAD}${REST} y\n`, cut: "x [redacted] y\n" },
  "big.txt": { raw: `${HEAD}\n${REST}\n`.repeat(9000), cut: 413 },
  "binary.txt": { raw: `${HEAD}\u0000${REST}`, cut: 415 },
  "busy.txt": { raw: `${HEAD}\n${REST}\n`, cut: 503 },
  "uncounted.txt": { raw: `${HEAD}\n${REST}\n`, cut: 403 },
};
const fileOf = (path: string): RunFile => ({ path, size_bytes: FILES[path]!.raw.length, modified_at: "2026-11-27T20:00:00.000Z", content_type: "text/plain; charset=utf-8" });
const fileUrl = (path: string) => `/v2/runs/run_1/files/${path}`;

async function open(path: string) {
  const calls: string[] = [];
  const fetch = (async (url: string) => {
    calls.push(String(url));
    const [where, query] = String(url).split("?");
    const file = FILES[where!.slice("/v2/runs/run_1/files/".length)]!;
    if (query !== "cut=run") return new Response(file.raw, { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } });
    if (typeof file.cut === "string") return new Response(file.cut, { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } });
    const message = file.cut === 403 ? "This run was handed secrets of its own, and its end erased them; this file was not counted at that end as it is now. Read it raw." : `refused ${file.cut}`;
    return new Response(JSON.stringify({ error: { code: "refused", message } }), { status: file.cut, headers: { "content-type": "application/json" } });
  }) as typeof globalThis.fetch;
  const v2 = createClient({ fetch });
  const f = runFixture("run.with-files");
  const run = { ...f.run, status: "completed", state: "idle" } as Run;
  const files = Object.keys(FILES).map(fileOf);
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  // Wired as the live run page wires it (LiveRun.tsx).
  await act(async () => {
    root!.render(createElement(RunDetail, { run, agentName: "maker", messages: messageFeatures, harnessSteers: true, rows: [], files, readFile: (r: RunFile) => v2.readFile("run_1", r.path), fileUrl, openFile: fileOf(path), actions: {}, tab: "files" }));
  });
  const dialog = host.querySelector("dialog")!;
  return { calls, dialog, text: dialog.textContent ?? "" };
}

const showsNoPiece = (text: string) => expect(PIECES.filter((piece) => text.includes(piece))).toEqual([]);

describe("the file viewer reads a run's text file under the run's cut", () => {
  it("asks the file route for its cut read (?cut=run)", async () => {
    const page = await open("said.txt");
    expect(page.calls).toEqual(["/v2/runs/run_1/files/said.txt?cut=run"]);
  });

  it("a file holding a held value's pieces shows the cut text, never a piece", async () => {
    const page = await open("said.txt");
    expect(page.text).toContain("[redacted]");
    showsNoPiece(page.text);
  });

  it("a file holding a held value whole shows it cut in place (control)", async () => {
    const page = await open("whole.txt");
    expect(page.text).toContain("x [redacted] y");
    showsNoPiece(page.text);
  });

  it("a file the cut read can't answer (over its size, not text, busy) is not shown, and the download gives its raw bytes", async () => {
    for (const path of ["big.txt", "binary.txt", "busy.txt"]) {
      const page = await open(path);
      expect(page.text, path).toContain("isn't shown here");
      expect(page.text, path).toContain("Download");
      showsNoPiece(page.text);
      act(() => root?.unmount());
      document.body.innerHTML = "";
    }
  });

  it("a file the cut read withholds says it is withheld, and does not invite a raw read", async () => {
    const page = await open("uncounted.txt");
    expect(page.text).toContain("withheld");
    expect(page.text).not.toMatch(/raw|Download it/);
    showsNoPiece(page.text);
  });

  it("the viewer's Download is the file's raw bytes, from its own route", async () => {
    const page = await open("said.txt");
    const download = [...page.dialog.querySelectorAll("a")].find((a) => a.textContent?.includes("Download"));
    expect(download?.getAttribute("href")).toBe(`${fileUrl("said.txt")}?download=1`);
  });
});
