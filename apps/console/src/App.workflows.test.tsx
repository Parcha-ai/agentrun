import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { App, route } from "./App";
import { workflowsHash } from "@/lib/workflowSection";
import { SERVED_AGENT } from "@/test/agent";

// The Workflows section is a destination of its own in the navigation, beside Agents; the generic agent pages stay.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
afterEach(() => { act(() => root?.unmount()); root = undefined; document.body.innerHTML = ""; vi.unstubAllGlobals(); localStorage.clear(); location.hash = ""; });

it("routes #/workflows, a new workflow and one workflow's editor, and leaves the agent addresses as they were", () => {
  expect(route("#/workflows")).toEqual({ section: "workflows" });
  expect(route("#/workflows/new")).toEqual({ section: "workflows", workflow: null });
  // A learned workflow's copy (the Learning tab's Open as new workflow): the new workflow's form, filled from it.
  expect(route("#/workflows/new?learned=kyb%2Fcheck&file=workflows%2Fvendor%2Fworkflow.json")).toEqual({ section: "workflows", workflow: null, learned: { agent: "kyb/check", file: "workflows/vendor/workflow.json" } });
  expect(route("#/workflows/new?learned=kyb-check")).toEqual({ section: "workflows", workflow: null });
  expect(route("#/workflows/kyb%2Fcheck/edit")).toEqual({ section: "workflows", workflow: "kyb/check" });
  expect(route("#/agents/kyb-check/workflow")).toEqual({ section: "agents", agent: "kyb-check", tab: "workflow" });
});

it("opens the Workflows list for an address whose id is a malformed escape, and throws nothing", () => {
  expect(route("#/workflows/%E0/edit")).toEqual({ section: "workflows" });
  expect(route("#/workflows/%/edit")).toEqual({ section: "workflows" });
});

it("opens the editor of an agent whose id is new at its own address, never the new workflow's form", () => {
  expect(route(workflowsHash("new"))).toEqual({ section: "workflows", workflow: "new" });
  expect(route(workflowsHash(null))).toEqual({ section: "workflows", workflow: null });
});

it("offers Workflows in the navigation, which opens the list of the server's workflow agents", async () => {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const agents = [
    { ...SERVED_AGENT, agent_id: "triage", kind: "agentic", revision: "r1", revisions: 1, archived_at: null, definition: { version: 1, name: "Support triage", instructions: "Triage.", harness: "pi", skills: [], tools: [] } },
    { ...SERVED_AGENT, agent_id: "kyb-check", kind: "workflow", revision: "r1", revisions: 1, archived_at: null, definition: { version: 1, name: "KYB check", workflow: { v: 2, name: "kyb", schemas: {}, root: { node: "chain", steps: [] } }, skills: [], tools: [] } },
  ];
  vi.stubGlobal("fetch", async (url: string) => {
    const path = new URL(url, "http://serve.test").pathname;
    if (path === "/v2/auth/session") return json({ password_set: true, signed_in: true, secrets_writable: true });
    if (path === "/v2/capabilities") return json({ models: { ready: true }, harnesses: [{ id: "pi", available: true }], tools: [], features: {} });
    if (path === "/v2/agents") return json({ agents, next_cursor: null });
    if (path === "/v2/runs") return json({ runs: [], next_cursor: null });
    return json({ error: { code: "not_found", message: path, retryable: false } }, 404);
  });
  location.hash = "#/runs";
  const host = document.body.appendChild(document.createElement("div")); root = createRoot(host);
  await act(async () => { root!.render(createElement(App)); });
  const nav = () => host.querySelector('nav[aria-label="Navigation"]');
  const end = Date.now() + 4000;
  while (!nav() && Date.now() < end) await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  const entry = [...nav()!.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Workflows");
  expect(entry).toBeTruthy();
  await act(async () => { entry!.click(); });
  expect(location.hash).toBe("#/workflows");
  const list = () => host.querySelector('[aria-label="Workflows"]');
  while (!list() && Date.now() < end) await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  expect(entry!.getAttribute("aria-current")).toBe("page");
  expect(list()?.textContent).toContain("KYB check");
  expect(list()?.textContent).not.toContain("Support triage");
});


/** App over a server with one workflow agent whose workflow has an agent node, "check", and capabilities that let a
 *  workflow's model node name `read` and `web_fetch`; App opened at `hash`. The selected node's tools field, once
 *  "check" is picked on the canvas. */
async function toolsFieldAt(hash: string) {
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  const workflow = { v: 2, name: "kyb", schemas: { Out: { type: "object", properties: {} } }, root: { node: "chain", steps: [{ node: "agent", label: "check", instructions: "Check.", out: "Out", as: "check" }] } };
  const agent = { ...SERVED_AGENT, agent_id: "kyb-check", kind: "workflow", revision: "r1", revisions: 1, archived_at: null, definition: { version: 1, name: "KYB check", workflow, skills: [], tools: [] } };
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const path = new URL(url, "http://serve.test").pathname;
    if (path === "/v2/auth/session") return json({ password_set: true, signed_in: true, secrets_writable: true });
    if (path === "/v2/capabilities") return json({ models: { ready: true }, harnesses: [{ id: "pi", available: true }], tools: [{ name: "web_fetch", available: true, summary: "Fetch a page." }], features: {}, workflows: { node_tools: ["read", "web_fetch"] } });
    if (path === "/v2/agents") return json({ agents: [agent], next_cursor: null });
    if (path === "/v2/agents/kyb-check") return json(agent, 200, { etag: "\"kyb-r1\"" });
    if (path === "/v2/agents/kyb-check/revisions") return json({ revisions: [], next_cursor: null });
    if (path === "/v2/workflows/validate" && init?.method === "POST") return json({ ok: true, issues: [], warnings: [] });
    if (path === "/v2/runs") return json({ runs: [], next_cursor: null });
    return json({ error: { code: "not_found", message: path, retryable: false } }, 404);
  });
  location.hash = hash;
  const host = document.body.appendChild(document.createElement("div")); root = createRoot(host);
  await act(async () => { root!.render(createElement(App)); });
  const wait = async (ok: () => boolean) => { const end = Date.now() + 4000; while (!ok() && Date.now() < end) await act(async () => { await new Promise((r) => setTimeout(r, 20)); }); };
  const node = () => host.querySelector<HTMLElement>('[data-node-label="check"]');
  await wait(() => node() !== null);
  expect(node(), "the node check on the canvas").toBeTruthy();
  // A click selects the node and a double-click opens its form, in a dialog drawn at the end of the body.
  await act(async () => { node()!.click(); node()!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
  const tools = () => document.body.querySelector("[data-node-form='/root/steps/0'] [data-field='tools']");
  await wait(() => tools()?.getAttribute("data-choice") === "many");
  return tools();
}

it("hands the server's capabilities to the workflow editor's node form", async () => {
  const tools = await toolsFieldAt(workflowsHash("kyb-check"));
  expect(tools, "the form's tools field").toBeTruthy();
  expect(tools!.getAttribute("data-choice")).toBe("many");
});

it("hands them to the node form in an agent's own editor too, where its workflow opens", async () => {
  const tools = await toolsFieldAt("#/agents/kyb-check/settings");
  expect(tools, "the form's tools field").toBeTruthy();
  expect(tools!.getAttribute("data-choice")).toBe("many");
});
