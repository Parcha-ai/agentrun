import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buttonVariants as consoleButtonVariants } from "@/components/ui/button";
import { Chip as ConsoleChip } from "@/components/ui/chip";
import { buttonVariants } from "@/workflow-ui/ui/button";
import { Chip, type ChipTone } from "@/workflow-ui/ui/chip";
import { RunGraphView } from "@/workflow-ui/components/RunGraphView";
import { WorkflowEditor } from "@/workflow-ui/components/WorkflowEditor";
import type { WorkflowCheck } from "@/workflow-ui/client";
import type { RunGraph } from "@/workflow-ui/lib/runGraph";
import escalated from "@/fixtures/run.escalated.graph.json";
import manifest from "../package.json";

// The workflow views (src/workflow-ui) are kept apart from the rest of the console, so that another console can render
// them: they import nothing of this console's, only the DSL's sources and a few npm packages, and they ask nothing of a
// server themselves; every request goes through a function the host passes them.

const sources = import.meta.glob("./workflow-ui/**/*.{ts,tsx}", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const files = Object.entries(sources).map(([path, text]) => ({ path: path.slice("./workflow-ui/".length), text }));
/** Every module a file names: `import … from`, `export … from`, a side-effect `import "…"`, and `import("…")`. */
const IMPORT = /(?:^|\n)\s*(?:import|export)\s[^;]*?from\s+["']([^"']+)["']|(?:^|\n)\s*import\s*["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;
const importsOf = (sources: { path: string; text: string }[]) =>
  sources.flatMap(({ path, text }) => [...text.matchAll(IMPORT)].map((match) => ({ path, spec: match[1] ?? match[2] ?? match[3]! })));
const imports = importsOf(files);

/** A source without its comments: client.ts's first line says the views fetch nothing, and saying so is not a call. A `//`
 *  counts as a comment only at a line's start or after a space, so the `//` of a URL in a string never hides the code
 *  after it. */
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
/** The browser's ways to reach a server; a view that names one asks a server something itself. */
const NETWORK = /\b(fetch|XMLHttpRequest|EventSource|WebSocket|sendBeacon)\b/g;
/** Each use of a network API in the sources' code, as "file: name". */
const networkOf = (found: { path: string; text: string }[]) =>
  found.flatMap(({ path, text }) => [...code(text).matchAll(NETWORK)].map((match) => `${path}: ${match[1]}`));

/** The npm packages the views may import: each one the console's own runtime dependency. */
const NPM = ["react", "@headlessui/react", "class-variance-authority", "clsx", "lucide-react", "tailwind-merge"];
const npmName = (spec: string) => spec.split("/").slice(0, spec.startsWith("@") ? 2 : 1).join("/");
/** Whether a relative import from `from` (a path inside the folder) stays inside the folder. */
const staysInside = (from: string, spec: string) => {
  const parts = from.split("/").slice(0, -1);
  for (const part of spec.split("/")) {
    if (part === "..") { if (parts.length === 0) return false; parts.pop(); } else if (part !== ".") parts.push(part);
  }
  return true;
};

/** The imports that reach outside the folder, as "file: module". */
const outsideOf = (found: { path: string; spec: string }[]) =>
  found.filter(({ path, spec }) => (spec.startsWith(".") ? !staysInside(path, spec) : !spec.startsWith("@dsl/") && !NPM.includes(npmName(spec)))).map(({ path, spec }) => `${path}: ${spec}`);

describe("the workflow views' folder", () => {
  it("holds the workflow graph, the run's graph, the node drawer and the editor", () => {
    const paths = files.map((file) => file.path);
    for (const path of ["components/WorkflowGraph.tsx", "components/RunGraphView.tsx", "components/NodeDrawer.tsx", "components/WorkflowEditor.tsx", "lib/wfGraph.ts", "lib/runGraph.ts", "lib/workflowDoc.ts", "client.ts"]) {
      expect(paths, path).toContain(path);
    }
  });
  it("imports nothing from outside it but the DSL's sources and its npm packages", () => {
    expect(files.length).toBeGreaterThan(0);
    expect(outsideOf(imports)).toEqual([]);
  });
  it("finds every form of import from outside it, a side-effect import among them", () => {
    // Each line joined from parts, so that a scan of this test file's own imports (the image build's, in
    // packages/serve/test/docker-context.test.mjs) never reads them as imports of its own.
    const line = (...parts: string[]) => parts.join("");
    const text = [
      line("import ", '"@/lib/setup"', ";"),
      line("import { a } from ", '"@/lib/a"', ";"),
      line("export { b } from ", '"../../lib/b"', ";"),
      line("const c = import(", '"@/lib/c"', ");"),
      line("import ", '"./inside.css"', ";"),
    ].join("\n");
    const planted = [{ path: "ui/chip.tsx", text }];
    expect(outsideOf(importsOf(planted))).toEqual(["ui/chip.tsx: @/lib/setup", "ui/chip.tsx: @/lib/a", "ui/chip.tsx: ../../lib/b", "ui/chip.tsx: @/lib/c"]);
  });
  it("lets through what it may import: the DSL's sources, its npm packages and its own files", () => {
    const line = (...parts: string[]) => parts.join("");
    const text = [
      line("import { graphOf } from ", '"@dsl/graph"', ";"),
      line("import { useState } from ", '"react"', ";"),
      line("import { X } from ", '"lucide-react/icons"', ";"),
      line("import { cn } from ", '"../lib/cn"', ";"),
      line("export { Chip } from ", '"./chip"', ";"),
    ].join("\n");
    const planted = [{ path: "ui/chip.tsx", text }];
    expect(importsOf(planted)).toHaveLength(5);
    expect(outsideOf(importsOf(planted))).toEqual([]);
  });
  it("calls no network API in its code: no fetch, XMLHttpRequest, EventSource, WebSocket or sendBeacon", () => {
    expect(files.length).toBeGreaterThan(0);
    expect(networkOf(files)).toEqual([]);
  });
  it("finds a network call in a handler or at a module's top, and passes one a comment names", () => {
    const planted = [
      { path: "components/RunGraphView.tsx", text: 'onClick={() => { void fetch(`/runs/${id}/pause`, { method: "POST" }); }}' },
      { path: "components/NodeDrawer.tsx", text: 'const ping = window.fetch("/health");\nconst s = new EventSource(url);' },
      { path: "lib/runGraph.ts", text: "navigator.sendBeacon(u);\nconst w = new WebSocket(u);\nconst x = new XMLHttpRequest();" },
      { path: "client.ts", text: '// The views fetch nothing themselves.\n/* nor open an EventSource */\nconst docs = "https://example.com"; fetch(docs);' },
    ];
    expect(networkOf(planted)).toEqual([
      "components/RunGraphView.tsx: fetch",
      "components/NodeDrawer.tsx: fetch",
      "components/NodeDrawer.tsx: EventSource",
      "lib/runGraph.ts: sendBeacon",
      "lib/runGraph.ts: WebSocket",
      "lib/runGraph.ts: XMLHttpRequest",
      "client.ts: fetch",
    ]);
  });
  it("takes only npm packages the console itself depends on", () => {
    const dependencies = Object.keys(manifest.dependencies);
    for (const name of NPM) expect(dependencies, name).toContain(name);
  });
});

// The views' buttons and chips are copies of the console's, so that they import nothing of its; a copy that drifts makes
// the same page draw two kinds of button.
describe("the workflow views' own buttons and chips", () => {
  it("draw as the console's do: each button variant and size, each chip tone", () => {
    const variants = ["outline", "primary", "solid", "destructive", "ghost"] as const;
    const sizes = ["xs", "sm", "md", "lg", "icon"] as const;
    for (const variant of [undefined, ...variants]) {
      for (const size of [undefined, ...sizes]) {
        expect(buttonVariants({ variant, size }), `${variant} ${size}`).toBe(consoleButtonVariants({ variant, size }));
      }
    }
    const tones: ChipTone[] = ["active", "success", "warning", "error", "muted", "plain", "info"];
    for (const tone of [undefined, ...tones]) {
      for (const label of [false, true]) {
        const props = { tone, label, title: "t", className: "x", children: "words" };
        expect(renderToStaticMarkup(createElement(Chip, props)), `${tone} ${label}`).toBe(renderToStaticMarkup(createElement(ConsoleChip, props)));
      }
    }
  });
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => { act(() => root?.unmount()); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); document.body.innerHTML = ""; });

describe("the workflow views and the server", () => {
  it("ask nothing of a server themselves: the run's graph, its node drawer and the editor's check go through the host's functions", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetch);
    const open = vi.spyOn(XMLHttpRequest.prototype, "open");
    const fileUrl = vi.fn((ref: string) => `host-file:${ref}`);
    const validate = vi.fn(async (_body: { workflow: unknown; tools?: string[] }): Promise<WorkflowCheck> => ({ ok: true, issues: [], warnings: [] }));
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const data = escalated.body as unknown as RunGraph;
    await act(async () => { root!.render(createElement(RunGraphView, { data, fileUrl, initial: { path: "/root/steps/0" } })); });
    expect(host.querySelector("[data-node-drawer]")).toBeTruthy();
    const text = JSON.stringify({ v: 2, name: "t", root: { node: "chain", steps: [{ node: "code", label: "a", code: "(s) => s" }] } }, null, 2);
    await act(async () => { root!.render(createElement(WorkflowEditor, { text, onText: () => {}, validate, tools: ["web_fetch"] })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(validate).toHaveBeenCalledTimes(1);
    expect(validate.mock.calls[0]![0]).toEqual({ workflow: JSON.parse(text), tools: ["web_fetch"] });
    expect(fetch).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });
});
