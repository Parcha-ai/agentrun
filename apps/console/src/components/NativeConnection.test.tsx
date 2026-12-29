import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { createClient } from "@/lib/client";
import { NativeConnections } from "./NativeConnections";
import { pageTitleClass } from "@/components/ui/toolbar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; });
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
const target = { runtime: "claude-code", project: "/workspace/project", selector: { kind: "agent", name: "frontend" }, machine_id: "source-machine", version: "2.1.0", model: "sonnet", fingerprint: "abc", configuration: [{ path: ".claude/agents/frontend.md", sha256: "abc" }], skills: ["review"], mcp_servers: ["docs"], state: "needs_verification", issues: [], capabilities: { launch: true, learning: true, workflows: false, approval: "native", usage: true } };

it("discovers on the server host without running, connects the selected native target, and preserves history import separately", async () => {
  const calls: { path: string; body: unknown }[] = [];
  const v2 = createClient({ fetch: (async (url, init) => {
    const path = new URL(String(url), "https://console.example.test").pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : null; calls.push({ path, body });
    if (path === "/v2/native/discover") return json({ machine_id: "source-machine", targets: [target] });
    if (path === "/v2/native/connect") return json({ agent: { agent_id: "frontend" }, native: { ...target, connected: true } });
    throw new Error(path);
  }) as typeof fetch });
  const host = document.body.appendChild(document.createElement("div")); root = createRoot(host);
  await act(async () => root.render(createElement(NativeConnections, { v2 })));
  expect(calls).toEqual([]);
  expect(host.textContent).toContain("cannot scan your laptop");
  expect(host.textContent).toContain("import selected history");
  const field = host.querySelector<HTMLInputElement>('input[aria-label="Project on server host"]')!;
  act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "/workspace/project"); field.dispatchEvent(new Event("input", { bubbles: true })); });
  await act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent === "Discover")!.click());
  expect(host.textContent).toContain("Self-improving: corrections · Learned workflows: not served · Usage: supported");
  expect(calls).toEqual([{ path: "/v2/native/discover", body: { project: "/workspace/project" } }]);
  expect(host.textContent).toContain("Needs verification");
  expect(host.textContent).not.toContain("Ready to run");
  expect(host.textContent).toContain("source-machine");
  expect(host.textContent).toContain("sonnet");
  await act(async () => host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
  await act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent === "Connect selected")!.click());
  expect(calls[1]).toEqual({ path: "/v2/native/connect", body: { project: "/workspace/project", runtime: "claude-code", selector: { kind: "agent", name: "frontend" } } });
  expect(host.querySelector('a[href="#/agents/frontend"]')).not.toBeNull();
  expect(calls.some((c) => c.path.endsWith("/runs"))).toBe(false);
});

it("offers remote connection without scanning the server's project files or claiming history was imported", async () => {
  const calls: string[] = [];
  const v2 = createClient({ fetch: (async (url) => {
    const path = new URL(String(url), "https://console.example.test").pathname;
    calls.push(path);
    if (path === "/v2/connectors") return json({ connectors: [] });
    throw new Error(path);
  }) as typeof fetch });
  const host = document.body.appendChild(document.createElement("div")); root = createRoot(host);
  await act(async () => root.render(createElement(NativeConnections, { v2 })));
  const source = host.querySelector<HTMLInputElement>('input[type="radio"][value="remote"]');
  expect(source).not.toBeNull();
  await act(async () => source!.click());
  expect(calls).toEqual(["/v2/connectors"]);
  expect(host.querySelector('input[aria-label="Project on server host"]')).toBeNull();
  expect(host.textContent).toContain("Connect remote agents");
  expect(host.textContent).toContain("No remote machines connected");
  expect(host.textContent).toContain("Past conversations are not shared");
  expect(host.querySelector<HTMLInputElement>('input[name="remote-connection-intent"][value="live"]')?.checked).toBe(true);
  expect(host.textContent).not.toContain("run AgentRun locally there and open its console");
});

it("leaves the connection method's tabs alone on their line, with this server's hand-off in its section's heading row", async () => {
  const v2 = createClient({ fetch: (async (url) => {
    if (new URL(String(url), "https://console.example.test").pathname === "/v2/connectors") return json({ connectors: [] });
    throw new Error(String(url));
  }) as typeof fetch });
  const host = document.body.appendChild(document.createElement("div")); root = createRoot(host);
  await act(async () => root.render(createElement(NativeConnections, { v2 })));
  // On this server the hand-off heads the section it belongs to, in its title's row, which wraps: as Another machine's does.
  const title = [...host.querySelectorAll('section[aria-label="Discover native setups"] h2')].find((h) => h.textContent === "Discover on this server")!;
  const row = title.parentElement!;
  expect(row.querySelector(':scope > [role="group"][aria-label$=" options"]')).not.toBeNull();
  expect(row.className.split(" ")).toEqual(expect.arrayContaining(["flex", "flex-wrap", "items-center", "gap-3"]));
  expect(host.querySelectorAll('[role="group"][aria-label$=" options"]')).toHaveLength(1);
  // The tabs and a button are both inline boxes. Side by side with no row around them they share one line: they touch,
  // and the shorter one sits on the text's baseline instead of an edge. So no tab puts an inline control beside the tabs.
  const inline = (el: Element | null) => !!el && el.className.split(" ").includes("inline-flex");
  for (const source of ["server", "remote", "observe"]) {
    await act(async () => host.querySelector<HTMLInputElement>(`input[type="radio"][value="${source}"]`)!.click());
    const tabs = host.querySelector('[role="radiogroup"][aria-label="Connection method"]')!;
    expect(inline(tabs.previousElementSibling), `${source}: an inline control before the tabs`).toBe(false);
    expect(inline(tabs.nextElementSibling), `${source}: an inline control after the tabs`).toBe(false);
  }
});

it("heads the page with the shared top bar, a back arrow and its name, and scrolls its body under it", async () => {
  location.hash = "#/agents/connect";
  const v2 = createClient({ fetch: (async (url) => { throw new Error(String(url)); }) as typeof fetch });
  const host = document.body.appendChild(document.createElement("div")); root = createRoot(host);
  await act(async () => root.render(createElement(NativeConnections, { v2 })));
  const page = host.querySelector('section[aria-label="Connect agent"]')!;
  // The bar comes first, as on every page under Agents, and holds the page's one h1 in the section-name type.
  const bar = page.firstElementChild!;
  expect(bar.tagName).toBe("HEADER");
  const title = bar.querySelector("h1")!;
  expect(title.textContent).toBe("Connect agent");
  expect(title.className.split(" ")).toEqual(expect.arrayContaining(pageTitleClass.split(" ")));
  expect(host.querySelectorAll("h1")).toHaveLength(1);
  // The body is the one box that scrolls, and the connection methods are in it, not in the bar.
  const body = bar.nextElementSibling!;
  expect(body.hasAttribute("data-page-body")).toBe(true);
  expect(body.querySelector('[role="radiogroup"][aria-label="Connection method"]')).not.toBeNull();
  expect([...host.querySelectorAll("button")].some((b) => b.textContent === "Back to agents")).toBe(false);
  // Back is the arrow every page's bar has: opened from elsewhere, it goes to Agents.
  await act(async () => bar.querySelector<HTMLButtonElement>('button[aria-label="Back"]')!.click());
  expect(location.hash).toBe("#/agents");
});

it("labels the coding-agent setup hand-off 'Connect a coding agent' on every connection tab", async () => {
  const v2 = createClient({ fetch: (async (url) => {
    if (new URL(String(url), "https://console.example.test").pathname === "/v2/connectors") return json({ connectors: [] });
    throw new Error(String(url));
  }) as typeof fetch });
  const host = document.body.appendChild(document.createElement("div")); root = createRoot(host);
  await act(async () => root.render(createElement(NativeConnections, { v2 })));
  for (const source of ["server", "remote", "observe"] as const) {
    await act(async () => host.querySelector<HTMLInputElement>(`input[type="radio"][value="${source}"]`)!.click());
    const group = host.querySelector('[role="group"][aria-label="Connect a coding agent options"]');
    expect(group, `${source}: group aria-label`).not.toBeNull();
    expect(group!.querySelector('[aria-label="Choose coding agent for Connect a coding agent"]'), `${source}: menu trigger aria-label`).not.toBeNull();
    expect(group!.textContent, `${source}: visible label`).toContain("Connect a coding agent");
    expect(host.textContent, `${source}: old label`).not.toContain("Connect your agents");
  }
});
