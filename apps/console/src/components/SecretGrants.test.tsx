import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { SecretGrants } from "./SecretGrants";
import { createClient } from "@/lib/client";
import type { SecretGrant } from "@/lib/v2";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A server holding `grants`: GET answers them, PUT replaces them (or answers `refuse` when given). `disk`: its GET
 *  /v2/workspace/disk answer (default: Archil off, no disk). */
function server(grants: SecretGrant[], refuse?: unknown, disk: unknown = { on: false, workspace_disk: null }) {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  let held = grants;
  const fetch = (async (url: string, init?: RequestInit) => {
    const call = { method: init?.method ?? "GET", path: String(url), body: init?.body ? JSON.parse(String(init.body)) : undefined };
    if (call.path.endsWith("/workspace/disk")) return json(200, disk);
    calls.push(call);
    if (call.method === "GET") return json(200, { grants: held });
    if (refuse) return json(422, refuse);
    held = (call.body as { grants: SecretGrant[] }).grants;
    return json(200, { grants: held });
  }) as typeof globalThis.fetch;
  return { v2: createClient({ fetch }), calls };
}

let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; });

async function open(v2: ReturnType<typeof createClient>, writable = true) {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(createElement(SecretGrants, { v2, writable })));
  const settle = async () => { for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
  await settle();
  const input = (name: string) => host.querySelector(`input[name="${name}"]`) as HTMLInputElement;
  const type = async (name: string, value: string) => {
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(name), value); input(name).dispatchEvent(new Event("input", { bubbles: true })); });
  };
  const click = async (button: HTMLButtonElement) => { await act(async () => { button.click(); }); await settle(); };
  const button = (label: RegExp, within: Element = host) => [...within.querySelectorAll("button")].find((b) => label.test((b.textContent ?? "").trim())) as HTMLButtonElement;
  return { host, input, type, click, button };
}

const GRANT = { agent: "triage", name: "GH_TOKEN", reference: "op://Agents/GitHub/token" };

describe("SecretGrants", () => {
  it("says none is granted by default, grants a key to every agent by name and reference, and removes it", async () => {
    const { v2, calls } = server([]);
    const page = await open(v2);
    expect(page.host.textContent).toContain("No key is granted");
    expect(page.input("grant-agent").value).toBe("*");
    await page.type("grant-name", "LINEAR_API_KEY");
    await page.type("grant-reference", "op-env://envpanes01/LINEAR_API_KEY");
    await page.click(page.button(/^Grant$/));
    expect(calls.filter((c) => c.method === "PUT")).toEqual([{ method: "PUT", path: "/v2/settings/secret-grants", body: { grants: [{ agent: "*", name: "LINEAR_API_KEY", reference: "op-env://envpanes01/LINEAR_API_KEY" }] } }]);
    const row = page.host.querySelector('[data-grant="*:LINEAR_API_KEY"]')!;
    expect(row.textContent).toContain("every agent");
    expect(page.input("grant-name").value).toBe("");
    await page.click(page.button(/^Remove$/, row));
    expect(calls.filter((c) => c.method === "PUT").at(-1)?.body).toEqual({ grants: [] });
    expect(page.host.textContent).toContain("No key is granted");
  });

  it("shows the server's words for a grant it refuses, and keeps what was there", async () => {
    const { v2 } = server([GRANT], { error: { code: "input_invalid", message: "grants[1].reference is not a 1Password reference: it starts op:// or op-env://.", retryable: false, fields: [{ field: "grants[1].reference", reason: "invalid", message: "grants[1].reference is not a 1Password reference: it starts op:// or op-env://." }] } });
    const page = await open(v2);
    await page.type("grant-name", "X");
    await page.type("grant-reference", "a literal");
    await page.click(page.button(/^Grant$/));
    expect(page.host.querySelector('[role="alert"]')?.textContent).toContain("grants[1].reference is not a 1Password reference");
    expect(page.host.querySelector('[data-grant="triage:GH_TOKEN"]')).not.toBeNull();
  });

  it("says every grant is workspace-wide on a workspace with its own disk, where each pane reads every agent's workspace at /ws, and marks a grant to one agent", async () => {
    const disk = { on: true, workspace_disk: { disk_id: "dsk-0123456789abcdef", pending: false, folders: ["wt/", "repos/", "desk/", "agents/"], desk: "desk/AGENTS.md", agents: [] } };
    const page = await open(server([GRANT, { agent: "*", name: "LINEAR_API_KEY", reference: "op-env://envpanes01/LINEAR_API_KEY" }], undefined, disk).v2);
    const note = page.host.querySelector('[data-grants-scope="workspace"]');
    expect(note?.textContent).toContain("every grant here is workspace-wide");
    expect(note?.textContent).toContain("/ws");
    expect(page.host.querySelector('[data-grant="triage:GH_TOKEN"]')?.textContent).toContain("triage, readable by every agent here");
    expect(page.host.querySelector('[data-grant="*:LINEAR_API_KEY"]')?.textContent).toContain("every agent");
    // No disk (or Archil off): no note, and a grant to one agent reads as that agent's.
    act(() => root?.unmount()); document.body.innerHTML = "";
    const plain = await open(server([GRANT]).v2);
    expect(plain.host.querySelector('[data-grants-scope="workspace"]')).toBeNull();
    expect(plain.host.querySelector('[data-grant="triage:GH_TOKEN"]')?.textContent).not.toContain("readable by every agent");
  });

  it("reads only, with no form or Remove, where the page can't write secrets", async () => {
    const page = await open(server([GRANT]).v2, false);
    expect(page.host.querySelector('[data-grant="triage:GH_TOKEN"]')?.textContent).toContain("op://Agents/GitHub/token");
    expect(page.host.querySelector("form")).toBeNull();
    expect(page.button(/^Remove$/)).toBeUndefined();
  });
});
