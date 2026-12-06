import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { WorkspaceDiskSection } from "./WorkspaceDisk";
import { createClient } from "@/lib/client";

// Settings → Workspace → Workspace disk over GET and POST /v2/workspace/disk and GET and PUT /v2/workspace/disk/files/{path}:
// Set up when there is no disk; then the workspace's and each agent's AGENTS.md, opened in place, edited and saved whole
// as JSON {content}; a refusal said under the file as the server said it.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DISK = "dsk-00000000000d15c0";
const madeView = { on: true, workspace_disk: { disk_id: DISK, pending: false, folders: ["wt/", "repos/", "desk/", "agents/"], desk: "desk/AGENTS.md", agents: [{ agent_id: "agent-a", folder: "agents/agent-a-0123456789abcdef/", instructions: "agents/agent-a-0123456789abcdef/AGENTS.md" }] } };
const none = { on: true, workspace_disk: null };

type Call = { method: string; path: string; type: string | null; body: unknown };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A server holding the disk (`made`) and its files, refusing a write when `refuse` says so. */
function server({ made = true, files = { "desk/AGENTS.md": "Use pnpm.\n", "agents/agent-a-0123456789abcdef/AGENTS.md": "You own billing.\n" } as Record<string, string>, refuse }: { made?: boolean; files?: Record<string, string>; refuse?: Response } = {}) {
  const calls: Call[] = [];
  let disk = made;
  const fetch = (async (url: string, init?: RequestInit) => {
    const call = { method: init?.method ?? "GET", path: String(url), type: new Headers(init?.headers).get("content-type"), body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call);
    if (call.path === "/v2/workspace/disk") {
      if (call.method === "POST") { disk = true; return json(200, { ...madeView, made: true, created: ["desk/AGENTS.md"] }); }
      return json(200, disk ? madeView : none);
    }
    const file = decodeURIComponent(call.path.replace("/v2/workspace/disk/files/", ""));
    if (call.method === "GET") return file in files ? new Response(files[file], { status: 200, headers: { "content-type": "text/markdown" } }) : json(404, { error: { code: "not_found", message: "no such file" } });
    if (refuse) return refuse;
    files[file] = (call.body as { content: string }).content;
    return json(200, { path: file, size_bytes: files[file]!.length, modified_at: "2026-12-06T00:00:00.000Z", content_type: "text/markdown" });
  }) as typeof globalThis.fetch;
  return { v2: createClient({ fetch }), calls, files };
}

let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; });

async function open(v2: ReturnType<typeof createClient>) {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(createElement(WorkspaceDiskSection, { v2 })));
  const settle = async () => { for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
  await settle();
  const button = (label: RegExp, within: Element = host) => [...within.querySelectorAll("button")].find((b) => label.test((b.textContent ?? "").trim()));
  const click = async (label: RegExp, within: Element = host) => { const b = button(label, within); expect(b, String(label)).toBeTruthy(); await act(async () => { b!.click(); }); await settle(); };
  const row = (path: string) => host.querySelector(`[data-instructions="${path}"]`) as HTMLElement;
  const type = async (el: HTMLTextAreaElement, value: string) => {
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => { set.call(el, value); el.dispatchEvent(new Event("input", { bubbles: true })); });
  };
  return { host, button, click, row, type, settle };
}

describe("Workspace disk", () => {
  it("with no disk: Set up makes it, and its instruction files are listed", async () => {
    const s = server({ made: false });
    const page = await open(s.v2);
    expect(page.host.querySelector("[data-workspace-disk]")).toBeNull();
    expect(page.host.querySelector("[data-instructions]")).toBeNull();
    await page.click(/^Set up$/);
    expect(s.calls.filter((c) => c.method === "POST").map((c) => c.path)).toEqual(["/v2/workspace/disk"]);
    expect(page.host.querySelector("[data-workspace-disk]")?.textContent).toBe(DISK);
    expect([...page.host.querySelectorAll("[data-instructions]")].map((el) => el.getAttribute("data-instructions"))).toEqual(["desk/AGENTS.md", "agents/agent-a-0123456789abcdef/AGENTS.md"]);
    expect(page.button(/^Set up$/)).toBeUndefined();
  });

  it("an agent's AGENTS.md opens in place, is edited, and is saved whole as JSON {content}", async () => {
    const s = server();
    const page = await open(s.v2);
    const path = "agents/agent-a-0123456789abcdef/AGENTS.md";
    await page.click(/^Edit$/, page.row(path));
    const area = page.row(path).querySelector("textarea") as HTMLTextAreaElement;
    expect(area.value).toBe("You own billing.\n");
    await page.type(area, "You own billing and invoices.\n");
    await page.click(/^Save$/, page.row(path));
    const put = s.calls.find((c) => c.method === "PUT")!;
    expect(put.path).toBe(`/v2/workspace/disk/files/${path}`);
    expect(put.type).toBe("application/json");
    expect(put.body).toEqual({ content: "You own billing and invoices.\n" });
    expect(s.files[path]).toBe("You own billing and invoices.\n");
    expect(page.row(path).querySelector("textarea")).toBeNull();
  });

  it("a refused save is said under the file, and the text is kept to try again", async () => {
    const s = server({ refuse: json(424, { error: { code: "upstream_failed", message: "The workspace's disk did not take desk/AGENTS.md: not reached" } }) });
    const page = await open(s.v2);
    await page.click(/^Edit$/, page.row("desk/AGENTS.md"));
    const area = page.row("desk/AGENTS.md").querySelector("textarea") as HTMLTextAreaElement;
    await page.type(area, "Use bun.\n");
    await page.click(/^Save$/, page.row("desk/AGENTS.md"));
    expect(page.row("desk/AGENTS.md").querySelector('[role="alert"]')?.textContent).toMatch(/did not take desk\/AGENTS\.md/);
    expect((page.row("desk/AGENTS.md").querySelector("textarea") as HTMLTextAreaElement).value).toBe("Use bun.\n");
    expect(s.files["desk/AGENTS.md"]).toBe("Use pnpm.\n");
  });
});
