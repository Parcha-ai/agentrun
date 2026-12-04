import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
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
const IMPORT = /(?:^|\n)\s*(?:import|export)\s[^;]*?from\s+["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;
const imports = files.flatMap(({ path, text }) => [...text.matchAll(IMPORT)].map((match) => ({ path, spec: match[1] ?? match[2]! })));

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

describe("the workflow views' folder", () => {
  it("holds the workflow graph, the run's graph, the node drawer and the editor", () => {
    const paths = files.map((file) => file.path);
    for (const path of ["components/WorkflowGraph.tsx", "components/RunGraphView.tsx", "components/NodeDrawer.tsx", "components/WorkflowEditor.tsx", "lib/wfGraph.ts", "lib/runGraph.ts", "lib/workflowDoc.ts", "client.ts"]) {
      expect(paths, path).toContain(path);
    }
  });
  it("imports nothing from outside it but the DSL's sources and its npm packages", () => {
    const outside = imports.filter(({ path, spec }) => (spec.startsWith(".") ? !staysInside(path, spec) : !spec.startsWith("@dsl/") && !NPM.includes(npmName(spec))));
    expect(files.length).toBeGreaterThan(0);
    expect(outside.map(({ path, spec }) => `${path}: ${spec}`)).toEqual([]);
  });
  it("takes only npm packages the console itself depends on", () => {
    const dependencies = Object.keys(manifest.dependencies);
    for (const name of NPM) expect(dependencies, name).toContain(name);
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
