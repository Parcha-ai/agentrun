import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkflowsSection } from "./WorkflowsPage";
import { createDemoFetch } from "@/demo/backend";
import { createClient } from "@/lib/client";
import { holdsMove } from "@/lib/useUnsavedChangesGuard";
import type { Agent } from "@/lib/agentForm";
import type { Upload, UploadedFile } from "@/lib/uploads";
import { WORKFLOW_STARTER } from "@/lib/workflowStarter";
import { SERVED_AGENT } from "@/test/agent";

// The Workflows section over a server whose fetch is stubbed: its list keeps to the workflow agents, a new workflow is
// made through the same create the agent editor sends, the editor saves a revision and shows the server's check, and Run
// starts the saved revision with its input and files, then opens the run.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => { act(() => root?.unmount()); root = undefined; document.body.innerHTML = ""; location.hash = ""; });

/** The console's own move (App's `go`): a page with unsaved changes holds it and asks first. */
const consoleGo = (hash: string) => { if (!holdsMove(hash)) location.hash = hash; };
/** Whether closing or reloading the tab now gets the browser's own prompt (beforeunload). */
const unloadAsks = () => { const e = new Event("beforeunload", { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; };
/** "Leave without saving?", open: its words. */
const asked = () => [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].find((d) => d.textContent?.includes("Leave without saving?"))?.textContent;

const WF = {
  v: 2, name: "kyb",
  schemas: {
    Input: { type: "object", required: ["company"], properties: { company: { type: "string" } }, examples: [{ company: "Acme Ltd" }] },
    Out: { type: "object", required: ["answer"], properties: { answer: { type: "string" } } },
  },
  input: { schemaId: "Input" }, output: { schemaId: "Out", path: "check" },
  root: { node: "chain", steps: [{ node: "agent", label: "check", state: { company: "{company}" }, out: "Out", as: "check", instructions: "Check the company." }] },
};
const agentOf = (id: string, name: string, kind: "agentic" | "workflow", definition: Record<string, unknown>, extra: Partial<Agent> = {}): Agent => ({
  ...SERVED_AGENT, agent_id: id, kind, revision: `${id}-r1`, revisions: 1, archived_at: null,
  definition: { version: 1, name, skills: [], tools: [], ...definition }, ...extra,
}) as Agent;
const TRIAGE = agentOf("triage", "Support triage", "agentic", { instructions: "Triage.", harness: "pi" });
const KYB = agentOf("kyb-check", "KYB check", "workflow", { description: "Checks a merchant against the registry.", workflow: WF });
const BATCH = agentOf("batch", "Invoice batch", "workflow", { workflow: { ...WF, name: "batch" } }, { runs: { count: 3, live: 1 } });

type Call = { method: string; path: string; body: unknown; headers: Headers };
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const refusal = (status: number, code: string, message: string, fields?: { field: string; message: string }[]) => json({ error: { code, message, retryable: false, ...(fields ? { fields } : {}) } }, status);

/** A client over a stubbed fetch: each request is kept, and `answer` says what the server answers (a 404 otherwise). */
function server(answer: (c: Call) => Response | Promise<Response> | undefined) {
  const calls: Call[] = [];
  const fetch = (async (url: string, init?: RequestInit) => {
    const c: Call = { method: init?.method ?? "GET", path: new URL(String(url), "http://serve.test").pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined, headers: new Headers(init?.headers) };
    calls.push(c);
    return (await answer(c)) ?? refusal(404, "not_found", c.path);
  }) as typeof globalThis.fetch;
  return { v2: createClient({ fetch }), calls, writes: () => calls.filter((c) => c.method !== "GET") };
}

const settle = async (n = 10) => { for (let i = 0; i < n; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
async function until(ok: () => boolean, ms = 2000) {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
}

async function mount(props: Parameters<typeof WorkflowsSection>[0]) {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => { root!.render(createElement(WorkflowsSection, props)); });
  await settle();
  // The run dialog renders outside the page (a portal), so controls are looked for in the whole document.
  const button = (label: RegExp) => [...document.querySelectorAll("button")].find((b) => label.test((b.getAttribute("aria-label") ?? b.textContent ?? "").trim()));
  const click = async (label: RegExp) => { const b = button(label); if (!b) throw new Error(`no button ${label}`); await act(async () => { b.click(); }); await settle(); };
  const type = async (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const field = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector);
  return { host, button, click, type, field };
}

describe("Workflows, the list", () => {
  it("lists only the server's workflow agents, each with its description, its runs and an Open action", async () => {
    const { v2 } = server((c) => (c.method === "GET" && c.path === "/v2/agents" ? json({ agents: [TRIAGE, KYB, BATCH], next_cursor: null }) : undefined));
    const go = vi.fn();
    const page = await mount({ v2, go });
    const list = page.host.querySelector('[aria-label="Workflows"]');
    expect(list?.textContent).toContain("KYB check");
    expect(list?.textContent).toContain("Checks a merchant against the registry.");
    expect(list?.textContent).toContain("Invoice batch");
    expect(list?.textContent).toMatch(/3 runs/);
    expect(list?.textContent).toMatch(/1 live/);
    expect(page.host.textContent).not.toContain("Support triage");
    await page.click(/^Open KYB check$/);
    expect(go).toHaveBeenCalledWith("#/workflows/kyb-check/edit");
  });

  it("with no workflow agents says so and offers New workflow", async () => {
    const { v2 } = server((c) => (c.path === "/v2/agents" ? json({ agents: [TRIAGE], next_cursor: null }) : undefined));
    const go = vi.fn();
    const page = await mount({ v2, go });
    expect(page.host.textContent).toContain("No workflows yet");
    expect(page.host.textContent).not.toContain("Support triage");
    const news = [...page.host.querySelectorAll("button")].filter((b) => b.textContent?.trim() === "New workflow");
    expect(news.length).toBeGreaterThan(0);
    await act(async () => { news.at(-1)!.click(); });
    expect(go).toHaveBeenCalledWith("#/workflows/new");
  });
});

describe("Workflows, a new one", () => {
  const made = (c: Call) => {
    const definition = (c.body as { definition: Record<string, unknown> }).definition;
    return json({ ...agentOf("vendor-check", String(definition.name), "workflow", definition) }, 201);
  };

  it("blank: creates a workflow agent from the minimal workflow, named as typed, and opens its editor", async () => {
    const { v2, writes } = server((c) => (c.method === "POST" && c.path === "/v2/agents" ? made(c) : undefined));
    const go = vi.fn();
    const page = await mount({ v2, go, workflow: null });
    await page.type(page.field<HTMLInputElement>("#workflow-name")!, "Vendor check");
    await page.type(page.field<HTMLTextAreaElement>("#workflow-description")!, "Checks vendors.");
    await page.click(/^Create workflow$/);
    expect(writes().map((c) => [c.method, c.path])).toEqual([["POST", "/v2/agents"]]);
    expect(writes()[0]!.body).toEqual({ definition: { version: 1, name: "Vendor check", description: "Checks vendors.", workflow: { ...WORKFLOW_STARTER, name: "Vendor check" }, skills: [], tools: [] } });
    expect(go).toHaveBeenCalledWith("#/workflows/vendor-check/edit");
  });

  it("from pasted JSON: the server's check takes it, then the agent is created with that workflow", async () => {
    const { v2, writes } = server((c) => {
      if (c.method === "POST" && c.path === "/v2/workflows/validate") return json({ ok: true, issues: [], warnings: [] });
      if (c.method === "POST" && c.path === "/v2/agents") return made(c);
      return undefined;
    });
    const go = vi.fn();
    const page = await mount({ v2, go, workflow: null });
    await page.type(page.field<HTMLInputElement>("#workflow-name")!, "Vendor check");
    await act(async () => { page.field<HTMLInputElement>('input[type="radio"][value="paste"]')!.click(); });
    await page.type(page.field<HTMLTextAreaElement>("#workflow-json")!, JSON.stringify(WF, null, 2));
    await page.click(/^Create workflow$/);
    expect(writes().map((c) => [c.method, c.path])).toEqual([["POST", "/v2/workflows/validate"], ["POST", "/v2/agents"]]);
    expect(writes()[0]!.body).toEqual({ workflow: WF });
    expect(writes()[1]!.body).toEqual({ definition: { version: 1, name: "Vendor check", workflow: WF, skills: [], tools: [] } });
    expect(go).toHaveBeenCalledWith("#/workflows/vendor-check/edit");
  });

  it("holds a move away while the form has words in it, asks first, and goes on Leave", async () => {
    const { v2, writes } = server(() => undefined);
    location.hash = "#/workflows/new";
    const page = await mount({ v2, go: consoleGo, workflow: null });
    await page.type(page.field<HTMLInputElement>("#workflow-name")!, "Vendor check");
    await page.click(/^Back to workflows$/);
    expect(location.hash).toBe("#/workflows/new");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Leave without saving?");
    await page.click(/^Leave$/);
    expect(location.hash).toBe("#/workflows");
    expect(writes()).toEqual([]);
  });

  it("lets a created workflow open its editor: nothing is left unsaved, so nothing holds the move", async () => {
    const { v2 } = server((c) => (c.method === "POST" && c.path === "/v2/agents" ? made(c) : undefined));
    location.hash = "#/workflows/new";
    const page = await mount({ v2, go: consoleGo, workflow: null });
    await page.type(page.field<HTMLInputElement>("#workflow-name")!, "Vendor check");
    await page.click(/^Create workflow$/);
    expect(location.hash).toBe("#/workflows/vendor-check/edit");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("asks before leaving while the create is on its way: one that then fails keeps the form here, and says why", async () => {
    let answer!: (r: Response) => void;
    const { v2 } = server((c) => (c.method === "POST" && c.path === "/v2/agents" ? new Promise<Response>((r) => { answer = r; }) : undefined));
    location.hash = "#/workflows/new";
    const page = await mount({ v2, go: consoleGo, workflow: null });
    const name = page.field<HTMLInputElement>("#workflow-name")!;
    await page.type(name, "Vendor check");
    await page.click(/^Create workflow$/);
    await page.click(/^Back to workflows$/);
    expect(location.hash).toBe("#/workflows/new");
    expect(asked()).toMatch(/being created/);
    expect(unloadAsks()).toBe(true);
    await act(async () => { answer(refusal(422, "input_invalid", "An agent named Vendor check exists.")); });
    await settle();
    await page.click(/^Stay$/);
    expect(location.hash).toBe("#/workflows/new");
    expect(name.value).toBe("Vendor check");
    expect(page.host.textContent).toContain("An agent named Vendor check exists.");
  });

  it("from a learned workflow: opens its copy as pasted JSON, lists each value the server redacted by path, and holds Create until each is set", async () => {
    // As GET .../learning/files/{file} serves a draft that held one of the host's secrets: each cut "[redacted]" in place.
    const learned = { ...WF, name: "vendor", root: { node: "chain", steps: [{ ...WF.root.steps[0], state: { company: "{company}", key: "[redacted]", "[redacted]": "[redacted]" }, instructions: "Sign in as [redacted], then check." }] } };
    const { v2, writes } = server((c) => {
      if (c.method === "GET" && c.path === "/v2/agents/kyb-check/learning/files/workflows%2Fvendor%2Fworkflow.json") return new Response(JSON.stringify(learned, null, 2), { headers: { "content-type": "application/json", etag: '"wf-v1"' } });
      if (c.method === "POST" && c.path === "/v2/workflows/validate") return json({ ok: true, issues: [], warnings: [] });
      if (c.method === "POST" && c.path === "/v2/agents") return made(c);
      return undefined;
    });
    const go = vi.fn();
    const page = await mount({ v2, go, workflow: null, learned: { agent: "kyb-check", file: "workflows/vendor/workflow.json" } });
    const text = page.field<HTMLTextAreaElement>("#workflow-json")!;
    expect(JSON.parse(text.value)).toEqual(learned);
    expect(page.field<HTMLInputElement>("#workflow-name")!.value).toBe("vendor");
    const redacted = () => [...page.host.querySelectorAll('[aria-label="Redacted values"] li')].map((li) => li.textContent);
    expect(redacted()).toEqual([
      "/root/steps/0/state/key this value was redacted in the learned copy; set it before saving",
      "/root/steps/0/state/[redacted] this value was redacted in the learned copy; set it before saving",
      "/root/steps/0/instructions this value was redacted in the learned copy; set it before saving",
    ]);
    expect(page.button(/^Create workflow$/)!.disabled).toBe(true);
    await page.type(text, text.value.replace('"key": "[redacted]"', '"key": "{key}"').replace(/,\s*"\[redacted\]": "\[redacted\]"/, ""));
    expect(redacted()).toEqual(["/root/steps/0/instructions this value was redacted in the learned copy; set it before saving"]);
    expect(page.button(/^Create workflow$/)!.disabled).toBe(true);
    await page.type(text, text.value.replace("Sign in as [redacted], then check.", "Check."));
    expect(redacted()).toEqual([]);
    await page.click(/^Create workflow$/);
    expect(writes().map((c) => c.path)).toEqual(["/v2/workflows/validate", "/v2/agents"]);
    expect((writes()[1]!.body as { definition: { workflow: unknown } }).definition.workflow).toEqual({ ...learned, root: { node: "chain", steps: [{ ...learned.root.steps[0], state: { company: "{company}", key: "{key}" }, instructions: "Check." }] } });
    expect(go).toHaveBeenCalledWith("#/workflows/vendor-check/edit");
  });

  it("from a learned workflow the server redacted whole: says so, and Create stays off", async () => {
    const { v2 } = server((c) => (c.method === "GET" && c.path.includes("/learning/files/") ? new Response("[redacted]", { headers: { "content-type": "application/json", etag: '"wf-v1"' } }) : undefined));
    const page = await mount({ v2, go: vi.fn(), workflow: null, learned: { agent: "kyb-check", file: "workflows/kyb/workflow.json" } });
    expect(page.host.textContent).toContain("The server redacted this whole workflow");
    expect(page.button(/^Create workflow$/)!.disabled).toBe(true);
  });

  it("from a learned workflow that cannot be read: says so, and Try again reads it again", async () => {
    let reads = 0;
    const { v2 } = server((c) => {
      if (c.method !== "GET" || !c.path.includes("/learning/files/")) return undefined;
      reads += 1;
      return reads === 1 ? refusal(500, "internal", "the store is down") : new Response(JSON.stringify(WF), { headers: { "content-type": "application/json", etag: '"wf-v1"' } });
    });
    const page = await mount({ v2, go: vi.fn(), workflow: null, learned: { agent: "kyb-check", file: "workflows/kyb/workflow.json" } });
    expect(page.host.textContent).toContain("The learned workflow could not be read");
    await page.click(/^Try again$/);
    expect(JSON.parse(page.field<HTMLTextAreaElement>("#workflow-json")!.value)).toEqual(WF);
  });

  it("from a learned workflow that cannot be read: once JSON is typed in its place, offers no Try again that would replace it", async () => {
    const { v2 } = server((c) => (c.method === "GET" && c.path.includes("/learning/files/") ? refusal(500, "internal", "the store is down") : undefined));
    const page = await mount({ v2, go: vi.fn(), workflow: null, learned: { agent: "kyb-check", file: "workflows/kyb/workflow.json" } });
    expect(page.button(/^Try again$/)).toBeDefined();
    const text = page.field<HTMLTextAreaElement>("#workflow-json")!;
    await page.type(text, JSON.stringify(WF, null, 2));
    expect(page.host.textContent).toContain("The learned workflow could not be read");
    expect(page.button(/^Try again$/)).toBeUndefined();
    expect(JSON.parse(text.value)).toEqual(WF);
  });

  it("from a learned workflow with a key the server redacted and a clean value: lists the key, and holds Create until it is renamed", async () => {
    const learned = { ...WF, name: "vendor", root: { node: "chain", steps: [{ ...WF.root.steps[0], state: { company: "{company}", "[redacted]": "{company}" } }] } };
    const { v2 } = server((c) => {
      if (c.method === "GET" && c.path.includes("/learning/files/")) return new Response(JSON.stringify(learned, null, 2), { headers: { "content-type": "application/json", etag: '"wf-v1"' } });
      return undefined;
    });
    const page = await mount({ v2, go: vi.fn(), workflow: null, learned: { agent: "kyb-check", file: "workflows/vendor/workflow.json" } });
    const redacted = () => [...page.host.querySelectorAll('[aria-label="Redacted values"] li')].map((li) => li.textContent);
    expect(redacted()).toEqual(["/root/steps/0/state/[redacted] this value was redacted in the learned copy; set it before saving"]);
    expect(page.button(/^Create workflow$/)!.disabled).toBe(true);
    const text = page.field<HTMLTextAreaElement>("#workflow-json")!;
    await page.type(text, text.value.replace('"[redacted]": "{company}"', '"name": "{company}"'));
    expect(redacted()).toEqual([]);
    expect(page.button(/^Create workflow$/)!.disabled).toBe(false);
  });

  it("refuses pasted text that is not JSON, inline, and sends nothing", async () => {
    const { v2, writes } = server(() => undefined);
    const go = vi.fn();
    const page = await mount({ v2, go, workflow: null });
    await page.type(page.field<HTMLInputElement>("#workflow-name")!, "Vendor check");
    await act(async () => { page.field<HTMLInputElement>('input[type="radio"][value="paste"]')!.click(); });
    await page.type(page.field<HTMLTextAreaElement>("#workflow-json")!, '{ "v": 2, "name": ');
    await act(async () => { page.button(/^Create workflow$/)!.click(); });
    await settle();
    expect(page.host.querySelector('[role="alert"]')?.textContent).toMatch(/not JSON/);
    expect(writes()).toEqual([]);
    expect(go).not.toHaveBeenCalled();
  });

  it("refuses pasted JSON the server's check refuses, listing its issues, and creates nothing", async () => {
    const { v2, writes } = server((c) => (c.method === "POST" && c.path === "/v2/workflows/validate"
      ? json({ ok: false, issues: [{ path: "/root/steps/0", code: "STATE_PATH_UNPRODUCED", message: "check: requires \"vendor\" but no upstream node produces it" }], warnings: [] })
      : undefined));
    const go = vi.fn();
    const page = await mount({ v2, go, workflow: null });
    await page.type(page.field<HTMLInputElement>("#workflow-name")!, "Vendor check");
    await act(async () => { page.field<HTMLInputElement>('input[type="radio"][value="paste"]')!.click(); });
    await page.type(page.field<HTMLTextAreaElement>("#workflow-json")!, JSON.stringify(WF));
    await page.click(/^Create workflow$/);
    expect(page.host.textContent).toContain("check: requires \"vendor\" but no upstream node produces it");
    expect(writes().map((c) => c.path)).toEqual(["/v2/workflows/validate"]);
    expect(go).not.toHaveBeenCalled();
  });
  it("lists an issue whose words already name its node once, without its pointer before them; any other with its pointer", async () => {
    const { v2 } = server((c) => (c.method === "POST" && c.path === "/v2/workflows/validate"
      ? json({ ok: false, issues: [
        { path: "/root/steps/0", code: "SCHEMA_UNKNOWN", message: "root.steps[0] (j): out schema required (one of workflow.schemas)" },
        { path: "/root/steps/1", code: "STATE_PATH_UNPRODUCED", message: "check: requires \"vendor\" but no upstream node produces it" },
      ], warnings: [] })
      : undefined));
    const page = await mount({ v2, go: vi.fn(), workflow: null });
    await page.type(page.field<HTMLInputElement>("#workflow-name")!, "Vendor check");
    await act(async () => { page.field<HTMLInputElement>('input[type="radio"][value="paste"]')!.click(); });
    await page.type(page.field<HTMLTextAreaElement>("#workflow-json")!, JSON.stringify(WF));
    await page.click(/^Create workflow$/);
    const listed = [...page.host.querySelectorAll('[aria-label="Issues"] li')].map((li) => li.textContent);
    expect(listed).toEqual(["root.steps[0] (j): out schema required (one of workflow.schemas)", "/root/steps/1 check: requires \"vendor\" but no upstream node produces it"]);
  });
});

describe("Workflows, the editor", () => {
  /** The editor's server: the agent at r1 (its ETag), a check that answers `check`, a save that answers r2. */
  /** `save`: what a save answers in place of the next revision (one that hangs, say). */
  const editorServer = (check: unknown = { ok: true, issues: [], warnings: [] }, run?: (c: Call) => Response, save?: () => Promise<Response>) => server((c) => {
    if (c.method === "GET" && c.path === "/v2/agents/kyb-check") return json(KYB, 200, { etag: "\"kyb-r1\"" });
    if (c.method === "POST" && c.path === "/v2/workflows/validate") return json(check);
    if (c.method === "PUT" && c.path === "/v2/agents/kyb-check/definition") {
      if (save) return save();
      const body = c.body as { definition: Record<string, unknown> };
      return json({ ...KYB, revision: "kyb-check-r2", revisions: 2, definition: body.definition }, 200, { etag: "\"kyb-r2\"" });
    }
    if (c.method === "POST" && c.path === "/v2/agents/kyb-check/runs") return run ? run(c) : json({ run_id: "run_1", agent_id: "kyb-check", status: "queued" }, 202);
    if (c.method === "DELETE" && c.path.startsWith("/v2/files/")) return new Response("", { status: 204 });
    return undefined;
  });

  it("saves a changed workflow as the agent's next revision, with its note, on the revision it loaded", async () => {
    const { v2, writes } = editorServer();
    const page = await mount({ v2, go: vi.fn(), workflow: "kyb-check" });
    const edited = { ...WF, root: { ...WF.root, steps: [{ ...WF.root.steps[0], instructions: "Check the company against the registry." }] } };
    await page.type(page.host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Workflow JSON"]')!, JSON.stringify(edited, null, 2));
    await page.type(page.host.querySelector<HTMLInputElement>('input[aria-label="Revision note"]')!, "Name the registry");
    await page.click(/^Save revision$/);
    const put = writes().find((c) => c.method === "PUT")!;
    expect(put.path).toBe("/v2/agents/kyb-check/definition");
    expect(put.headers.get("if-match")).toBe("\"kyb-r1\"");
    expect(put.body).toEqual({ definition: { ...KYB.definition, version: 2, workflow: edited }, note: "Name the registry" });
    expect(page.host.querySelector('[role="status"]')?.textContent).toMatch(/Saved/);
  });

  /** The workflow with its one step's instructions changed. */
  const withInstructions = (instructions: string) => ({ ...WF, root: { ...WF.root, steps: [{ ...WF.root.steps[0], instructions }] } });

  it("asks before leaving edits typed while a save is on its way, which that save does not carry", async () => {
    const { v2, writes } = editorServer(undefined, undefined, () => new Promise<Response>(() => {}));
    location.hash = "#/workflows/kyb-check/edit";
    const page = await mount({ v2, go: consoleGo, workflow: "kyb-check" });
    const box = page.host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Workflow JSON"]')!;
    await page.type(box, JSON.stringify(withInstructions("First edit."), null, 2));
    await page.click(/^Save revision$/);
    expect(writes().filter((c) => c.method === "PUT")).toHaveLength(1);
    await page.type(box, JSON.stringify(withInstructions("Second edit, typed while the save is on its way."), null, 2));
    await page.click(/^Back to workflows$/);
    expect(location.hash).toBe("#/workflows/kyb-check/edit");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Leave without saving?");
  });

  it("asks before leaving while a save is on its way, and the tab's close asks too: one that then fails keeps the edits here", async () => {
    let answer!: (r: Response) => void;
    const { v2 } = editorServer(undefined, undefined, () => new Promise<Response>((r) => { answer = r; }));
    location.hash = "#/workflows/kyb-check/edit";
    const page = await mount({ v2, go: consoleGo, workflow: "kyb-check" });
    const box = page.host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Workflow JSON"]')!;
    const edited = JSON.stringify(withInstructions("First edit."), null, 2);
    await page.type(box, edited);
    await page.click(/^Save revision$/);
    await page.click(/^Back to workflows$/);
    expect(location.hash).toBe("#/workflows/kyb-check/edit");
    expect(asked()).toMatch(/on its way/);
    expect(unloadAsks()).toBe(true);
    // Another tab saved first: the save is refused while the question is open.
    await act(async () => { answer(refusal(412, "precondition_failed", "The agent changed since it was read.")); });
    await settle();
    await page.click(/^Stay$/);
    expect(location.hash).toBe("#/workflows/kyb-check/edit");
    expect(box.value).toBe(edited);
    expect(page.host.querySelector('[role="alert"]')?.textContent).toContain("The agent changed since it was read.");
  });

  it("asks before leaving when the edit is undone back to the saved workflow while its save is on its way", async () => {
    let answer!: (r: Response) => void;
    const { v2 } = editorServer(undefined, undefined, () => new Promise<Response>((r) => { answer = r; }));
    location.hash = "#/workflows/kyb-check/edit";
    const page = await mount({ v2, go: consoleGo, workflow: "kyb-check" });
    const box = page.host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Workflow JSON"]')!;
    const saved = box.value;
    const edited = withInstructions("First edit.");
    await page.type(box, JSON.stringify(edited, null, 2));
    await page.click(/^Save revision$/);
    // Undone while the save that carries the edit is on its way: the screen reads as the saved workflow again.
    await page.type(box, saved);
    await page.click(/^Back to workflows$/);
    expect(location.hash).toBe("#/workflows/kyb-check/edit");
    expect(asked()).toMatch(/on its way/);
    expect(unloadAsks()).toBe(true);
    await page.click(/^Stay$/);
    // The save lands with the edit: what is on screen is now the unsaved change.
    await act(async () => { answer(json({ ...KYB, revision: "kyb-check-r2", revisions: 2, definition: { ...KYB.definition, workflow: edited } }, 200, { etag: "\"kyb-r2\"" })); });
    await settle();
    expect(page.host.textContent).toContain("revision 2 · unsaved changes");
    expect(box.value).toBe(saved);
  });

  it("leaves without asking once the save has landed, and the tab's close no longer asks", async () => {
    const { v2 } = editorServer();
    location.hash = "#/workflows/kyb-check/edit";
    const page = await mount({ v2, go: consoleGo, workflow: "kyb-check" });
    await page.type(page.host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Workflow JSON"]')!, JSON.stringify(withInstructions("First edit."), null, 2));
    await page.click(/^Save revision$/);
    expect(page.host.querySelector('[role="status"]')?.textContent).toMatch(/Saved/);
    expect(unloadAsks()).toBe(false);
    await page.click(/^Back to workflows$/);
    expect(location.hash).toBe("#/workflows");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("says so in the conflict's place when Reload cannot read the current revision, and keeps the edits", async () => {
    let reads = 0;
    const { v2 } = server((c) => {
      if (c.method === "GET" && c.path === "/v2/agents/kyb-check") return ++reads === 1 ? json(KYB, 200, { etag: "\"kyb-r1\"" }) : refusal(500, "internal", "The agent store could not be read.");
      if (c.method === "POST" && c.path === "/v2/workflows/validate") return json({ ok: true, issues: [], warnings: [] });
      if (c.method === "PUT" && c.path === "/v2/agents/kyb-check/definition") return refusal(412, "precondition_failed", "The agent changed since it was read.");
      return undefined;
    });
    const page = await mount({ v2, go: vi.fn(), workflow: "kyb-check" });
    const box = page.host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Workflow JSON"]')!;
    const edited = JSON.stringify(withInstructions("First edit."), null, 2);
    await page.type(box, edited);
    await page.click(/^Save revision$/);
    expect(page.host.querySelector('[role="alert"]')?.textContent).toContain("Another save landed first");
    await page.click(/^Reload$/);
    expect(reads).toBe(2);
    const alerts = [...page.host.querySelectorAll('[role="alert"]')].map((a) => a.textContent ?? "");
    expect(alerts.join(" | ")).not.toContain("Another save landed first");
    expect(alerts.join(" | ")).toContain("The agent store could not be read.");
    expect(page.button(/^Try again$/)).toBeTruthy();
    expect(box.value).toBe(edited);
  });

  it("a save after a failed Reload shows how that save ended, not the old read failure", async () => {
    let reads = 0;
    const { v2 } = server((c) => {
      if (c.method === "GET" && c.path === "/v2/agents/kyb-check") return ++reads === 1 ? json(KYB, 200, { etag: "\"kyb-r1\"" }) : refusal(500, "internal", "The agent store could not be read.");
      if (c.method === "POST" && c.path === "/v2/workflows/validate") return json({ ok: true, issues: [], warnings: [] });
      if (c.method === "PUT" && c.path === "/v2/agents/kyb-check/definition") return refusal(412, "precondition_failed", "The agent changed since it was read.");
      return undefined;
    });
    const page = await mount({ v2, go: vi.fn(), workflow: "kyb-check" });
    await page.type(page.host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Workflow JSON"]')!, JSON.stringify(withInstructions("First edit."), null, 2));
    await page.click(/^Save revision$/);
    await page.click(/^Reload$/);
    expect(page.host.textContent).toContain("The agent store could not be read.");
    await page.click(/^Save revision$/);
    const alerts = [...page.host.querySelectorAll('[role="alert"]')].map((a) => a.textContent ?? "").join(" | ");
    expect(alerts).toContain("Another save landed first");
    expect(alerts).not.toContain("The agent store could not be read.");
  });

  it("takes the saved workflow reformatted or with its keys reordered as no change: Save stays off and Run on", async () => {
    const { v2 } = editorServer();
    const page = await mount({ v2, go: vi.fn(), workflow: "kyb-check" });
    const box = page.host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Workflow JSON"]')!;
    const { v, name, schemas, input, output, root: steps } = WF;
    await page.type(box, JSON.stringify({ root: steps, output, input, schemas, name, v }));
    expect(page.button(/^Save revision$/)!.disabled).toBe(true);
    expect(page.button(/^Run$/)!.disabled).toBe(false);
    expect(page.host.textContent).not.toContain("unsaved changes");
    await page.type(box, JSON.stringify({ ...WF, name: "kyb-2" }));
    expect(page.button(/^Save revision$/)!.disabled).toBe(false);
    expect(page.button(/^Run$/)!.disabled).toBe(true);
  });

  it("shows the server's check of the workflow under its JSON", async () => {
    const { v2 } = editorServer({ ok: false, issues: [{ path: "/root/steps/0", code: "STATE_PATH_UNPRODUCED", message: "check: requires \"vendor\" but no upstream node produces it" }], warnings: [] });
    const page = await mount({ v2, go: vi.fn(), workflow: "kyb-check" });
    const problems = () => page.host.querySelector('[aria-label="Problems"]')?.textContent ?? "";
    await until(() => problems().includes("no upstream node produces it"));
    expect(problems()).toContain("check: requires \"vendor\" but no upstream node produces it");
  });

  it("links to the agent's own settings for what this page does not edit", async () => {
    const { v2 } = editorServer();
    const page = await mount({ v2, go: vi.fn(), workflow: "kyb-check" });
    const link = [...page.host.querySelectorAll("a")].find((a) => a.textContent?.includes("Agent settings"));
    expect(link?.getAttribute("href")).toBe("#/agents/kyb-check/settings");
  });

  it("hands the server's capabilities on to the node form: a selected node's tools are picked from those it may name", async () => {
    const capabilities = { tools: [{ name: "web_fetch", available: true, summary: "Fetch a page." }], workflows: { node_tools: ["read", "web_fetch"] } };
    // The node's form opens in a dialog, drawn at the end of the body.
    const toolsOf = () => document.body.querySelector("[data-node-form='/root/steps/0'] [data-field='tools']");
    const select = async () => {
      const node = page.host.querySelector<HTMLElement>('[data-node-label="check"]');
      expect(node, "the node check").toBeTruthy();
      await act(async () => { node!.click(); node!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
      await settle();
    };
    let page = await mount({ v2: editorServer().v2, go: vi.fn(), workflow: "kyb-check", capabilities });
    await select();
    expect(toolsOf(), "the form's tools field").toBeTruthy();
    expect(toolsOf()!.getAttribute("data-choice")).toBe("many");
    expect(toolsOf()?.textContent).toContain("web_fetch");
    act(() => root?.unmount());
    document.body.innerHTML = "";
    page = await mount({ v2: editorServer().v2, go: vi.fn(), workflow: "kyb-check" });
    await select();
    expect(toolsOf()).toBeTruthy();
    expect(toolsOf()!.hasAttribute("data-choice")).toBe(false);
  });

  it("opens the node's form once, in the editor's dialog on a double-click, and no panel of its own beside it", async () => {
    const page = await mount({ v2: editorServer().v2, go: vi.fn(), workflow: "kyb-check" });
    const node = page.host.querySelector<HTMLElement>('[data-node-label="check"]');
    expect(node, "the node check").toBeTruthy();
    await act(async () => { node!.click(); });
    await settle();
    expect(document.body.querySelectorAll("[data-node-form]")).toHaveLength(0);
    await act(async () => { node!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
    await settle();
    expect(document.body.querySelectorAll('[aria-label="Node properties"]')).toHaveLength(1);
    expect(document.body.querySelectorAll("[data-node-form]")).toHaveLength(1);
    expect(document.body.querySelector("[data-node-form]")!.closest("[role=dialog]")).toBeTruthy();
    expect(page.host.querySelector("[data-slot]")).toBeNull();
  });

  it("Run sends the example input and the attached files, then opens the run's live page", async () => {
    const pending: ((f: UploadedFile) => void)[] = [];
    const upload: Upload = () => new Promise((resolve) => { pending.push(resolve); });
    const { v2, writes } = editorServer();
    const go = vi.fn();
    const page = await mount({ v2, go, workflow: "kyb-check", upload, limits: { max_files_per_run: 20, max_upload_bytes: 50 * 2 ** 20 } });
    await page.click(/^Run$/);
    const input = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="The workflow\'s input, as JSON"]')!;
    expect(JSON.parse(input.value)).toEqual({ company: "Acme Ltd" });
    await act(async () => {
      const picker = document.querySelector<HTMLInputElement>('input[type="file"]')!;
      Object.defineProperty(picker, "files", { value: [new File(["%PDF"], "certificate.pdf", { type: "application/pdf" })], configurable: true });
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(page.button(/^Start run$/)!.disabled).toBe(true);
    await act(async () => { pending[0]!({ file_id: "file_1", path: "certificate.pdf", size_bytes: 4, content_type: "application/pdf", sha256: "a".repeat(64), status: "ready" }); });
    await settle();
    await page.click(/^Start run$/);
    const start = writes().find((c) => c.path === "/v2/agents/kyb-check/runs")!;
    expect(start.body).toEqual({ input: { company: "Acme Ltd" }, revision: "kyb-check-r1", file_ids: ["file_1"] });
    expect(start.headers.get("idempotency-key")).toBeTruthy();
    expect(go).toHaveBeenCalledWith("#/runs/run_1");
  });

  it("Run sends the input as edited, and no files when none are attached", async () => {
    const { v2, writes } = editorServer();
    const go = vi.fn();
    const page = await mount({ v2, go, workflow: "kyb-check" });
    await page.click(/^Run$/);
    await page.type(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="The workflow\'s input, as JSON"]')!, '{ "company": "Globex" }');
    await page.click(/^Start run$/);
    expect(writes().find((c) => c.path === "/v2/agents/kyb-check/runs")!.body).toEqual({ input: { company: "Globex" }, revision: "kyb-check-r1" });
    expect(go).toHaveBeenCalledWith("#/runs/run_1");
  });

  it("Run starts the revision the page shows, not one another tab saved since", async () => {
    const { v2, writes } = editorServer();
    const page = await mount({ v2, go: vi.fn(), workflow: "kyb-check" });
    expect(page.host.textContent).toContain("revision 1");
    await page.click(/^Run$/);
    await page.click(/^Start run$/);
    expect((writes().find((c) => c.path === "/v2/agents/kyb-check/runs")!.body as { revision?: string }).revision).toBe("kyb-check-r1");
  });

  it("Run after a save starts the revision that save made", async () => {
    const { v2, writes } = editorServer();
    const page = await mount({ v2, go: vi.fn(), workflow: "kyb-check" });
    await page.type(page.host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Workflow JSON"]')!, JSON.stringify(withInstructions("First edit."), null, 2));
    await page.click(/^Save revision$/);
    expect(page.host.textContent).toContain("revision 2");
    await page.click(/^Run$/);
    await page.click(/^Start run$/);
    expect((writes().find((c) => c.path === "/v2/agents/kyb-check/runs")!.body as { revision?: string }).revision).toBe("kyb-check-r2");
  });

  it("a run the server refuses says the server's message as given, and opens nothing", async () => {
    const message = "This server keeps run folders on Archil: a workflow run can't take files here yet.";
    const { v2 } = editorServer(undefined, () => refusal(409, "files_unsupported", message));
    const go = vi.fn();
    const page = await mount({ v2, go, workflow: "kyb-check" });
    await page.click(/^Run$/);
    await page.click(/^Start run$/);
    expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toContain(message);
    expect(go).not.toHaveBeenCalled();
  });
});

describe("Workflows, in demo mode", () => {
  it("lists the sample workflows, and an edit saves in this page, never to the server", async () => {
    const real = vi.fn(async (_input: unknown, _init?: RequestInit) => json({}));
    const v2 = createClient({ fetch: createDemoFetch({ real: real as unknown as typeof fetch }) });
    const page = await mount({ v2, go: vi.fn() });
    await until(() => !!page.host.querySelector('[aria-label="Workflows"]'));
    const list = page.host.querySelector('[aria-label="Workflows"]')!.textContent;
    expect(list).toContain("KYB check");
    expect(list).toContain("Prohibited goods jury");
    expect(list).not.toContain("Weekly risk brief");
    act(() => root?.unmount());
    const editor = await mount({ v2, go: vi.fn(), workflow: "kyb-check" });
    await until(() => !!editor.host.querySelector('textarea[aria-label="Workflow JSON"]'));
    const box = editor.host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Workflow JSON"]')!;
    const changed = { ...JSON.parse(box.value), name: "kyb-renamed" };
    await editor.type(box, JSON.stringify(changed, null, 2));
    await editor.click(/^Save revision$/);
    // The demo answers after a moment, as a server would.
    await until(() => /Saved/.test(editor.host.querySelector('[role="status"]')?.textContent ?? ""));
    expect(editor.host.querySelector('[role="status"]')?.textContent).toMatch(/Saved revision 3/);
    expect(real.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method && (init as RequestInit).method !== "GET")).toEqual([]);
  });
});

describe("Workflows, a step's app tools", () => {
  const SEND = "mcp:mail/SEND_EMAIL";
  const FIND = "mcp:mail/FIND_EMAIL";
  const ASKS = { permission: "ask", default_permission: "ask", permissions: ["ask", "allow", "deny"] };
  const MAIL = { name: "mail", url: "https://mail.test/mcp", auth: { type: "none" }, source: "composio", toolkit: "gmail", credential: null, tools: [
    { name: "SEND_EMAIL", title: "Send email", description: "Sends an email.", effect: "write", ...ASKS, input_schema: { type: "object", required: ["to"], properties: { to: { type: "string" } } } },
    { name: "FIND_EMAIL", title: "Find email", description: "Finds an email.", effect: "read", ...ASKS },
    { name: "WIPE", title: "Empty the mailbox", effect: "destructive", permission: "deny", default_permission: "ask", permissions: ["ask", "allow", "deny"] },
  ] };
  const sends = { ...WF, root: { ...WF.root, steps: [...WF.root.steps, { node: "call", label: "send", via: "tool", tool: SEND, args: { to: "{company}" }, out: "Out", as: "sent" }] } };
  const appServer = (definition: Record<string, unknown> = {}) => server((c) => {
    const agent = agentOf("mailer", "Mailer", "workflow", { workflow: sends, ...definition });
    if (c.method === "GET" && c.path === "/v2/agents/mailer") return json(agent, 200, { etag: "\"m-r1\"" });
    if (c.method === "GET" && c.path === "/v2/settings/mcp-servers") return json({ servers: [MAIL] });
    if (c.method === "POST" && c.path === "/v2/workflows/validate") return json({ ok: true, issues: [], warnings: [] });
    if (c.method === "PUT") return json({ ...agent, revision: "mailer-r2", revisions: 2, definition: (c.body as { definition: Record<string, unknown> }).definition }, 200, { etag: "\"m-r2\"" });
    return undefined;
  });
  const row = (page: { host: Element }, name: string) => page.host.querySelector(`[data-app-tool="${name}"]`);
  const lastCheck = (calls: Call[]) => calls.filter((c) => c.path === "/v2/workflows/validate").at(-1)?.body as { tool_settings?: unknown; approvals?: unknown } | undefined;

  it("lists each tool a step uses by its name, allows it here, checks with that and saves it with the workflow", async () => {
    const { v2, calls, writes } = appServer();
    const page = await mount({ v2, go: vi.fn(), workflow: "mailer" });
    expect(row(page, SEND)!.textContent).toContain("Send email");
    expect(row(page, SEND)!.textContent).toContain("Not allowed yet");
    expect(row(page, SEND)!.textContent, "no address where a name belongs").not.toContain("SEND_EMAIL");
    expect(row(page, FIND), "only the tools the steps use").toBeNull();
    expect(page.button(/^Save revision$/)!.disabled).toBe(true);
    await page.click(/^Allow Send email to run without asking$/);
    expect(row(page, SEND)!.textContent).not.toContain("Not allowed yet");
    await until(() => !!lastCheck(calls)?.tool_settings);
    expect(lastCheck(calls)!.tool_settings).toEqual({ [SEND]: { permission: "allow" } });
    await page.click(/^Save revision$/);
    const put = writes().find((c) => c.method === "PUT")!.body as { definition: Record<string, unknown> };
    expect(put.definition.tool_settings).toEqual({ [SEND]: { permission: "allow" } });
    expect(put.definition.workflow).toEqual(sends);
    expect(page.button(/^Save revision$/)!.disabled, "saved: nothing left to save").toBe(true);
  });

  it("takes an allowed tool back to asking, and keeps the agent's other settings", async () => {
    const { v2, writes } = appServer({ tool_settings: { web_search: { permission: "deny" }, [SEND]: { permission: "allow" } } });
    const page = await mount({ v2, go: vi.fn(), workflow: "mailer" });
    expect(page.button(/^Allow Send email to run without asking$/)!.getAttribute("aria-checked")).toBe("true");
    await page.click(/^Allow Send email to run without asking$/);
    await page.click(/^Save revision$/);
    expect((writes().find((c) => c.method === "PUT")!.body as { definition: Record<string, unknown> }).definition.tool_settings).toEqual({ web_search: { permission: "deny" } });
  });

  it("turns a tool off for an agent that never asks: a call of it is refused, not run", async () => {
    const { v2, writes } = appServer({ approvals: "never" });
    const page = await mount({ v2, go: vi.fn(), workflow: "mailer" });
    const allow = () => page.button(/^Allow Send email to run without asking$/)!.getAttribute("aria-checked");
    expect(allow()).toBe("true");
    await page.click(/^Allow Send email to run without asking$/);
    expect(allow()).toBe("false");
    await page.click(/^Save revision$/);
    expect((writes().find((c) => c.method === "PUT")!.body as { definition: Record<string, unknown> }).definition.tool_settings).toEqual({ [SEND]: { permission: "deny" } });
  });

  it("turns a tool back on for an agent that never asks as its own allow, not an ask left to run", async () => {
    const { v2, writes } = appServer({ approvals: "never", tool_settings: { [SEND]: { permission: "deny" } } });
    const page = await mount({ v2, go: vi.fn(), workflow: "mailer" });
    await page.click(/^Allow Send email to run without asking$/);
    expect(page.button(/^Allow Send email to run without asking$/)!.getAttribute("aria-checked")).toBe("true");
    await page.click(/^Save revision$/);
    expect((writes().find((c) => c.method === "PUT")!.body as { definition: Record<string, unknown> }).definition.tool_settings).toEqual({ [SEND]: { permission: "allow" } });
  });

  it.each([
    ["never asks, with no setting", { approvals: "never" }],
    ["never asks, with the tool allowed", { approvals: "never", tool_settings: { [SEND]: { permission: "allow" } } }],
    ["asks, with the tool set to ask", { tool_settings: { [SEND]: { permission: "ask" } } }],
  ])("changes nothing when a tool is switched away from what is saved and back: an agent that %s", async (_, definition) => {
    const page = await mount({ v2: appServer(definition).v2, go: vi.fn(), workflow: "mailer" });
    const now = () => [page.button(/^Allow Send email to run without asking$/)!.getAttribute("aria-checked"), page.button(/^Save revision$/)!.disabled];
    const [was] = now();
    await page.click(/^Allow Send email to run without asking$/);
    expect(now()).toEqual([was === "true" ? "false" : "true", false]);
    await page.click(/^Allow Send email to run without asking$/);
    expect(now()).toEqual([was, true]);
  });

  it("shows a tool as not allowed where the agent refuses its whole server behind an ask, and allows it by its own name", async () => {
    const held = { [SEND]: { permission: "ask" }, "mcp:mail/*": { permission: "deny" } };
    const { v2, writes } = appServer({ approvals: "never", tool_settings: held });
    const page = await mount({ v2, go: vi.fn(), workflow: "mailer" });
    const allow = () => page.button(/^Allow Send email to run without asking$/)!.getAttribute("aria-checked");
    expect(allow()).toBe("false");
    await page.click(/^Allow Send email to run without asking$/);
    expect(allow()).toBe("true");
    await page.click(/^Save revision$/);
    expect((writes().find((c) => c.method === "PUT")!.body as { definition: Record<string, unknown> }).definition.tool_settings).toEqual({ ...held, [SEND]: { permission: "allow" } });
  });

  it("switches off a tool another save allowed with a pin, once reloaded after a conflict, and keeps the pin", async () => {
    const pin = { to: "team@ours.example" };
    let theirs = false;
    const { v2, writes } = server((c) => {
      const agent = { ...agentOf("mailer", "Mailer", "workflow", { workflow: sends, ...(theirs ? { tool_settings: { [SEND]: { permission: "allow", pin } } } : { tool_settings: { [SEND]: { permission: "deny" } } }) }), revision: theirs ? "mailer-r2" : "mailer-r1" };
      if (c.method === "GET" && c.path === "/v2/agents/mailer") return json(agent, 200, { etag: theirs ? "\"m-r2\"" : "\"m-r1\"" });
      if (c.method === "GET" && c.path === "/v2/settings/mcp-servers") return json({ servers: [MAIL] });
      if (c.method === "POST" && c.path === "/v2/workflows/validate") return json({ ok: true, issues: [], warnings: [] });
      if (c.method === "PUT" && !theirs) { theirs = true; return refusal(412, "precondition_failed", "The agent changed since it was read."); }
      if (c.method === "PUT") return json({ ...agent, revision: "mailer-r3", revisions: 3, definition: (c.body as { definition: Record<string, unknown> }).definition }, 200, { etag: "\"m-r3\"" });
      return undefined;
    });
    const page = await mount({ v2, go: vi.fn(), workflow: "mailer" });
    await page.click(/^Allow Send email to run without asking$/);
    await page.click(/^Save revision$/);
    await page.click(/^Reload$/);
    await until(() => page.button(/^Save revision$/)?.disabled === true);
    await page.click(/^Allow Send email to run without asking$/);
    await page.click(/^Save revision$/);
    expect((writes().filter((c) => c.method === "PUT").at(-1)!.body as { definition: Record<string, unknown> }).definition.tool_settings).toEqual({ [SEND]: { pin } });
  });

  it("can't allow a tool the server refuses to every agent, and says so", async () => {
    const wipes = { ...sends, root: { ...sends.root, steps: [WF.root.steps[0], { ...sends.root.steps[1], tool: "mcp:mail/WIPE" }] } };
    const page = await mount({ v2: appServer({ workflow: wipes, tool_settings: { "mcp:mail/WIPE": { permission: "allow" } } }).v2, go: vi.fn(), workflow: "mailer" });
    expect(row(page, "mcp:mail/WIPE")!.textContent).toContain("Refused on this server for every agent");
    const allow = page.button(/^Allow Empty the mailbox to run without asking$/)!;
    expect([allow.getAttribute("aria-checked"), allow.disabled]).toEqual(["false", true]);
  });

  it("finds a tool of a saved server for the selected step: searched by its words, picked, and listed for allowing", async () => {
    const { v2, writes } = appServer();
    const page = await mount({ v2, go: vi.fn(), workflow: "mailer", capabilities: { tools: [], workflows: { node_tools: [] } } });
    await act(async () => { page.host.querySelector('[data-node-path="/root/steps/0"]')!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
    await settle();
    await page.click(/^Find an app's tool$/);
    const dialog = () => [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].find((d) => d.querySelector('input[type="search"]'));
    await page.type(dialog()!.querySelector<HTMLInputElement>('input[type="search"]')!, "finds an");
    const offered = [...dialog()!.querySelectorAll("[data-tool]")].map((b) => b.getAttribute("data-tool"));
    expect(offered).toEqual([FIND]);
    await act(async () => { dialog()!.querySelector<HTMLButtonElement>(`[data-tool="${FIND}"]`)!.click(); });
    await settle();
    expect(dialog(), "picked: the list closes").toBeUndefined();
    expect(row(page, FIND)!.textContent).toContain("Find email");
    await page.click(/^Save revision$/);
    const saved = (writes().find((c) => c.method === "PUT")!.body as { definition: { workflow: typeof WF } }).definition.workflow;
    expect((saved.root.steps[0] as { tools?: string[] }).tools).toEqual([FIND]);
  });
});
