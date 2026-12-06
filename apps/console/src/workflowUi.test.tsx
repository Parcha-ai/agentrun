import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Button as ConsoleButton } from "@/components/ui/button";
import { Chip as ConsoleChip } from "@/components/ui/chip";
import { cn as consoleCn } from "@/lib/utils";
import { Button } from "@/workflow-ui/ui/button";
import { Chip, type ChipTone } from "@/workflow-ui/ui/chip";
import { cn } from "@/workflow-ui/lib/cn";
import { RunGraphView } from "@/workflow-ui/components/RunGraphView";
import { WorkflowEditor } from "@/workflow-ui/components/WorkflowEditor";
import type { WorkflowCheck } from "@/workflow-ui/client";
import type { RunGraph } from "@/workflow-ui/lib/runGraph";
import escalated from "@/fixtures/run.escalated.graph.json";
import manifest from "../package.json";

// The workflow views (packages/workflow-ui/src, @/workflow-ui here) are kept apart from the rest of the console, so that another console can render
// them: they import nothing of this console's, only the DSL's sources and a few npm packages, and they ask nothing of a
// server themselves; every request goes through a function the host passes them.

const sources = import.meta.glob("../../../packages/workflow-ui/src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}", { query: "?raw", import: "default", eager: true, exhaustive: true }) as Record<string, string>;
const files = Object.entries(sources).map(([path, text]) => ({ path: path.slice("../../../packages/workflow-ui/src/".length), text }));

/** A source as the TypeScript compiler reads it, so a comment, a string or a view's text is never taken for code. */
const parse = ({ path, text }: { path: string; text: string }) =>
  ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, /\.[jt]sx$/.test(path) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
const walk = (node: ts.Node, visit: (node: ts.Node) => void): void => { visit(node); ts.forEachChild(node, (child) => walk(child, visit)); };

/** Every module a file names: `import … from`, `export … from`, a side-effect `import "…"`, `import("…")` (a value's
 *  or a type's, `import("…").T`), `import x = require("…")` and `require("…")`. An `import()` or `require()` of anything
 *  but a literal names no module this test can check, so it counts as one from outside. */
const importsOf = (found: { path: string; text: string }[]) =>
  found.flatMap((source) => {
    const specs: string[] = [];
    walk(parse(source), (node) => {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) specs.push(node.moduleSpecifier.text);
      else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
        const [spec] = node.arguments;
        specs.push(spec && ts.isStringLiteralLike(spec) ? spec.text : "import() of a computed name");
      } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) specs.push(node.argument.literal.text);
      else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && ts.isStringLiteralLike(node.moduleReference.expression)) specs.push(node.moduleReference.expression.text);
    });
    return specs.map((spec) => ({ path: source.path, spec }));
  });
const imports = importsOf(files);

/** The browser's ways to reach a server; a view whose code names one asks a server something itself. */
const NETWORK = new Set(["fetch", "fetchLater", "XMLHttpRequest", "EventSource", "WebSocket", "WebTransport", "sendBeacon"]);
/** Each use of a network API in the sources' code, as "file: name": a name (escaped or not, a property's too:
 *  `window.fetch`) or a bracketed literal one (`globalThis["fetch"]`). A word in a string, a view's text or a comment
 *  is not code. What it does not see, by design: a name put together at run time (`globalThis["fe" + "tch"]`), and the
 *  browser's other ways out (a Worker, an image's src, window.open), which a view has no reason to write. */
const networkOf = (found: { path: string; text: string }[]) =>
  found.flatMap((source) => {
    const uses: string[] = [];
    walk(parse(source), (node) => {
      const name = ts.isIdentifier(node) ? ts.idText(node) : ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : undefined;
      if (name !== undefined && NETWORK.has(name)) uses.push(`${source.path}: ${name}`);
    });
    return uses;
  });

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
  it("finds every form of import from outside it: a side-effect import, a type's import(), a require", () => {
    // Each line joined from parts, so that a scan of this test file's own imports (the image build's, in
    // packages/serve/test/docker-context.test.mjs) never reads them as imports of its own.
    const line = (...parts: string[]) => parts.join("");
    const text = [
      line("import ", '"@/lib/setup"', ";"),
      line("import { a } from ", '"@/lib/a"', ";"),
      line("export { b } from ", '"../../lib/b"', ";"),
      line("const c = import(", '"@/lib/c"', ");"),
      line("import ", '"./inside.css"', ";"),
      line("const d = import(", "url", ");"),
      line("export type U = import(", '"@/lib/v2"', ").RunUsage;"),
      line("import x = require(", '"@/lib/x"', ");"),
      line("const y = require(", '"@/lib/y"', ");"),
      line("const e = ", '"import { x } from \'@/lib/e\'"', ";"),
    ].join("\n");
    const planted = [{ path: "ui/chip.tsx", text }];
    expect(outsideOf(importsOf(planted))).toEqual(["ui/chip.tsx: @/lib/setup", "ui/chip.tsx: @/lib/a", "ui/chip.tsx: ../../lib/b", "ui/chip.tsx: @/lib/c", "ui/chip.tsx: import() of a computed name", "ui/chip.tsx: @/lib/v2", "ui/chip.tsx: @/lib/x", "ui/chip.tsx: @/lib/y"]);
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
  it("calls no network API in its code: no fetch, XMLHttpRequest, EventSource, WebSocket, WebTransport or sendBeacon", () => {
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
  it("finds a network call after a string, an attribute or a regex that holds what reads as a comment, and by a bracketed name", () => {
    const planted = [
      // An image upload: `image/*` in an attribute opens no comment, and the fetch after it, in the same element, counts.
      { path: "components/NodeDrawer.tsx", text: 'const Up = () => <input type="file" accept="image/*" onChange={(e) => { void fetch("/v2/files", { method: "POST", body: e.target.files?.[0] }); }} />;\nconst Note = () => <p>{/* a note */}</p>;' },
      { path: "lib/a.ts", text: 'const accept = "*/*"; const glob = "runs/*"; const trim = /^\\/*/;\nvoid fetch(accept);\n/* the end */' },
      { path: "lib/b.ts", text: 'const s = "a // b"; void fetch(s);\nconst t = `${s} // ${s}`; void fetch(t);' },
      { path: "components/C.tsx", text: "const C = () => <p>a // b {String(fetch)}</p>;" },
      { path: "lib/d.ts", text: 'void globalThis["fetch"]("/x");\nnavigator[`sendBeacon`]("/y");\nvoid \\u0066etch("/z");' },
    ];
    expect(networkOf(planted)).toEqual([
      "components/NodeDrawer.tsx: fetch",
      "lib/a.ts: fetch",
      "lib/b.ts: fetch",
      "lib/b.ts: fetch",
      "components/C.tsx: fetch",
      "lib/d.ts: fetch",
      "lib/d.ts: sendBeacon",
      "lib/d.ts: fetch",
    ]);
  });
  it("takes words in a string, a view's text or a comment for words, not calls", () => {
    const planted = [
      { path: "components/E.tsx", text: 'const E = () => <p title="fetch">Couldn\'t fetch the graph. {"Open a WebSocket?"}</p>;\n// fetch, sendBeacon\nconst m = `fetch ${1}`;' },
    ];
    expect(networkOf(planted)).toEqual([]);
  });
  it("takes only npm packages the console itself depends on", () => {
    const dependencies = Object.keys(manifest.dependencies);
    for (const name of NPM) expect(dependencies, name).toContain(name);
  });
});

// The views' buttons and chips are copies of the console's, so that they import nothing of its; a copy that drifts makes
// the same page draw two kinds of button.
describe("the workflow views' own buttons and chips", () => {
  const markup = (element: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(element);
  it("draw as the console's do: each button variant and size, each chip tone", () => {
    const variants = ["outline", "primary", "solid", "destructive", "ghost"] as const;
    const sizes = ["xs", "sm", "md", "lg", "icon"] as const;
    for (const variant of [undefined, ...variants]) {
      for (const size of [undefined, ...sizes]) {
        for (const extra of [{}, { type: "submit" as const, disabled: true, className: "x", title: "t" }]) {
          const props = { variant, size, ...extra, children: "words" };
          expect(markup(createElement(Button, props)), `${variant} ${size}`).toBe(markup(createElement(ConsoleButton, props)));
        }
      }
    }
    const tones: ChipTone[] = ["active", "success", "warning", "error", "muted", "plain", "info"];
    for (const tone of [undefined, ...tones]) {
      for (const label of [false, true]) {
        const props = { tone, label, title: "t", className: "x", children: "words" };
        expect(markup(createElement(Chip, props)), `${tone} ${label}`).toBe(markup(createElement(ConsoleChip, props)));
      }
    }
  });
  it("merge classes as the console does, its own token scales known", () => {
    for (const classes of [["text-body", "text-primary-text"], ["h-control-sm", "h-7"], ["rounded-action", "rounded-none"], ["text-micro", "text-small"], ["px-2", "px-4"], ["bg-primary/10", "bg-accent"], ["caps", "font-sans"]]) {
      expect(cn(...classes), classes.join(" ")).toBe(consoleCn(...classes));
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
    const readFile = vi.fn(async (ref: string) => new Blob([ref]));
    const validate = vi.fn(async (_body: { workflow: unknown; tools?: string[] }): Promise<WorkflowCheck> => ({ ok: true, issues: [], warnings: [] }));
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    // The judge's decision with a page it saw: the drawer reads it through the host's function, as a Blob.
    const recorded = escalated.body as unknown as RunGraph;
    const data = { ...recorded, decisions: recorded.decisions.map((d) => ({ ...d, images: [{ token: "<page1>", ref: "pages/1.png", url: null }] })) } as unknown as RunGraph;
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => "blob:page");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    await act(async () => { root!.render(createElement(RunGraphView, { data, readFile, initial: { path: "/root/steps/1" } })); });
    expect(host.querySelector("[data-node-drawer]")).toBeTruthy();
    expect(readFile.mock.calls.map(([ref]) => ref)).toEqual(["pages/1.png"]);
    expect(host.querySelector("[data-node-drawer] img")?.getAttribute("src")).toBe("blob:page");
    const text = JSON.stringify({ v: 2, name: "t", root: { node: "chain", steps: [{ node: "code", label: "a", code: "(s) => s" }] } }, null, 2);
    await act(async () => { root!.render(createElement(WorkflowEditor, { text, onText: () => {}, validate, tools: ["web_fetch"] })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(validate).toHaveBeenCalledTimes(1);
    expect(validate.mock.calls[0]![0]).toEqual({ workflow: JSON.parse(text), tools: ["web_fetch"] });
    expect(fetch).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });
});
