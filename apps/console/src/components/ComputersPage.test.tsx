import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComputersPage, RUNNING_POLL_MS } from "./ComputersPage";
import { SETTINGS_PAGES } from "./Settings";
import { SIGN_IN_TO_CHANGE } from "@/lib/secrets";
import { route } from "@/App";
import { createClient } from "@/lib/client";
import { when } from "@/lib/format";
import type { ComputerChoices, ComputerKindView, ComputerProvider, Computers, ComputerSecret, PairedComputer, RunningRun } from "@/lib/v2";

// Settings → Computers over GET /v2/computers, PUT /v2/computers/{provider}/keys, POST /v2/computers/{provider}/test and
// GET /v2/computers/{provider}/choices (a picked key, Orgo's workspace, picked by name):
// a section per kind with the server's why when it isn't offered, each provider under every kind it serves with its keys
// as SecretRows by their KEY (never a value), required or Optional, with where each is set and when, and its why; the
// metered line on a metered provider of a kind that bills by the minute; Paste or Replace of one key sends only that KEY and leaves no value in the
// page, a removal sends null, a key the environment holds is greyed with nothing to paste, a refusal is said in the
// server's words, and a test says the server's passed or failed.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// The workspace picker's positioning watches its field's size; jsdom has no ResizeObserver.
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;

/** Obvious fakes: none of these is a key anywhere. */
const FAKE = "not-a-real-key-0123456789";

const E2B_WHY = "E2B needs E2B_API_KEY saved: save it in Settings → Computers";
const PHONE_WHY = "no provider serves a phone computer";
const CHANGED = "2026-11-09T01:00:00.000Z";
const METERED = "This provider bills by the minute through your own vendor account, and those minutes aren't counted in a run's spending cap.";
/** A provider's secret as served: its full name "computer:<provider>:<KEY>". */
const secret = (provider: string, key: string, set: boolean, source: ComputerSecret["source"] = set ? "console" : null): ComputerSecret => ({ name: `computer:${provider}:${key}`, set, source, changed_at: source === "console" ? CHANGED : null });
/** Where a choice's runs have their shell and their folder, as a Mode 1 server serves it: a computer that binds the run's
 *  folder gives every host tool; one that holds none, the file tools only. */
const MOUNTS = { folder: "bind" as const, shell: "computer" as const, host_tools: ["read", "write", "edit", "bash", "bash_background", "bash_output", "bash_input", "bash_signal", "bash_list"] };
const NO_SHELL = { folder: null, shell: "none" as const, host_tools: ["read", "write", "edit"], shell_note: "No computer on this server: the agent gets the file tools only, no shell. Pick a computer to run commands." };
const docker: ComputerProvider = { id: "docker", name: "Docker", metered: false, secrets: [], required: [], ready: true, last_start: null, runs_refused: null, ...MOUNTS };
const e2b = (saved = false): ComputerProvider => ({ id: "e2b", name: "E2B", metered: true, secrets: [secret("e2b", "E2B_API_KEY", saved)], required: ["computer:e2b:E2B_API_KEY"], ready: saved, ...(saved ? {} : { why: E2B_WHY }), last_start: null, runs_refused: null, ...NO_SHELL });
const orgo: ComputerProvider = { id: "orgo", name: "Orgo", metered: true, secrets: [secret("orgo", "ORGO_API_KEY", true)], required: ["computer:orgo:ORGO_API_KEY"], ready: true, last_start: null, runs_refused: null, ...NO_SHELL };
const kernel: ComputerProvider = { id: "kernel", name: "Kernel", metered: true, secrets: [secret("kernel", "KERNEL_API_KEY", false), secret("kernel", "KERNEL_REGION", false)], required: ["computer:kernel:KERNEL_API_KEY"], ready: false, why: "Kernel needs KERNEL_API_KEY saved", last_start: null, runs_refused: null, ...NO_SHELL };
/** Daytona's key is in the server's environment: it wins, greyed, with nothing to paste over it. */
const daytona: ComputerProvider = { id: "daytona", name: "Daytona", metered: true, secrets: [secret("daytona", "DAYTONA_API_KEY", true, "env")], required: ["computer:daytona:DAYTONA_API_KEY"], ready: true, last_start: null, runs_refused: null, ...NO_SHELL };
/** A person's own Mac, paired and attached; it is also a provider of the desktop kind. */
/** A paired computer of no OS the page knows: it is shown by what its hello says. */
const DESK: PairedComputer = {
  id: "cmp-abc", name: "desk-1", kind: "desktop", serves: ["desktop"], unserved: null, runs_refused: null, os: "windows", os_version: "11", device: { maker: "Acme", model: "Book 14" }, arch: "x86_64",
  screen: { width: 1920, height: 1080, scale: 1 }, groups: ["screen", "input.pointer", "input.keys"], features: { "ui.tree": { off: "no accessibility grant" } },
  driver: "0.2.0", online: true, held_by_run: null, held_until: null, held_on: null, hold_note: null, pairing: "pairing-mine", created_at: "2026-11-12T10:00:30.000Z", seen_at: "2026-11-12T10:00:31.000Z",
};
const DESK_PROVIDER: ComputerProvider = { id: "cmp-abc", name: "desk-1 (windows)", metered: false, secrets: [], required: [], ready: true, last_start: null, runs_refused: null, ...NO_SHELL };
const kind = (k: ComputerKindView["kind"], providers: ComputerProvider[], extra: Partial<ComputerKindView> = {}): ComputerKindView => ({ kind: k, offered: true, groups: [], tools: [], settings: [], record: { available: true }, providers, ...extra });
const view = (saved = false): Computers => ({
  paired: [],
  kinds: [
    kind("none", []),
    kind("sandbox", [docker, e2b(saved), daytona]),
    kind("desktop", [e2b(saved), orgo]),
    kind("phone", [], { offered: false, why: PHONE_WHY }),
    kind("browser", [kernel]),
  ],
});

type Call = { method: string; path: string; type: string | null; body: unknown };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
/** A server that answers GET with `views` in turn (the last one again after), a provider's choices GET with `choices`
 *  in turn, and PUT and POST with `write`. GET /computers/running is its own read, answered with `running` in turn
 *  (none going, unless given; a promise answers when it settles) and counted apart (`runningReads`): `calls` are the
 *  page's other requests. */
function server(views: (Computers | Response)[], write: (call: Call) => Response | Promise<Response> = () => json(200, {}), choices: (ComputerChoices | Response)[] = [{ choices: [] }], running: (RunningRun[] | Response | Promise<RunningRun[]>)[] = [[]]) {
  const calls: Call[] = [];
  let read = 0;
  let chose = 0;
  const counts = { runningReads: 0 };
  const fetch = (async (url: string, init?: RequestInit) => {
    const call = { method: init?.method ?? "GET", path: String(url), type: new Headers(init?.headers).get("content-type"), body: init?.body ? JSON.parse(String(init.body)) : undefined };
    if (call.method === "GET" && call.path.endsWith("/computers/running")) { const r = await running[Math.min(counts.runningReads++, running.length - 1)]!; return r instanceof Response ? r : json(200, { runs: r }); }
    calls.push(call);
    if (call.method === "GET" && call.path.endsWith("/choices")) { const c = choices[Math.min(chose++, choices.length - 1)]!; return c instanceof Response ? c : json(200, c); }
    if (call.method === "GET") { const v = views[Math.min(read++, views.length - 1)]!; return v instanceof Response ? v : json(200, v); }
    return write(call);
  }) as typeof globalThis.fetch;
  return { v2: createClient({ fetch }), calls, counts };
}

let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; vi.unstubAllGlobals(); });

async function open(v2: ReturnType<typeof createClient>, writable = true) {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(createElement(ComputersPage, { v2, writable })));
  const settle = async () => { for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
  await settle();
  const section = (label: string) => host.querySelector(`section[aria-label="${label}"]`)!;
  /** A provider's row under a kind's section. */
  const row = (kindLabel: string, name: string) => [...section(kindLabel).querySelectorAll("li")].find((li) => li.querySelector("[data-provider]")?.textContent === name)!;
  const button = (within: Element, label: RegExp) => [...within.querySelectorAll("button")].find((b) => label.test((b.textContent ?? "").trim()));
  const click = async (within: Element, label: RegExp) => { const b = button(within, label); expect(b, String(label)).toBeTruthy(); await act(async () => { b!.click(); }); await settle(); };
  const type = async (within: Element, name: string, value: string) => {
    const input = within.querySelector(`input[name="${name}"]`) as HTMLInputElement;
    expect(input, name).toBeTruthy();
    await act(async () => { input.value = value; input.dispatchEvent(new Event("input", { bubbles: true })); });
  };
  const submit = async (form: HTMLFormElement) => { await act(async () => { form.requestSubmit(); }); await settle(); };
  /** A key's SecretRow under a provider's row, by its KEY. */
  const key = (within: Element, name: string) => within.querySelector(`li[data-secret$=":${name}"]`)!;
  return { host, section, row, key, button, click, type, submit, settle };
}

describe("Settings → Computers", () => {
  it("pastes into the clicked provider's field without saving or filling its other occurrence", async () => {
    vi.stubGlobal("navigator", { clipboard: { readText: () => Promise.resolve(FAKE) } });
    const { v2, calls } = server([view()]);
    const p = await open(v2);
    const target = p.row("Desktop", "E2B");
    await p.click(p.key(target, "E2B_API_KEY"), /^Paste$/);
    expect(target.querySelector<HTMLInputElement>('input[name="E2B_API_KEY"]')?.value).toBe(FAKE);
    expect(p.row("Sandbox", "E2B").querySelector("input")).toBeNull();
    expect(p.button(target, /^Save$/)?.disabled).toBe(false);
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
    expect(p.host.innerHTML).not.toContain(FAKE);
  });

  it("is a Settings tab, at #/settings/computers", () => {
    expect(SETTINGS_PAGES.map((p) => p.label)).toContain("Computers");
    expect(route("#/settings/computers")).toEqual({ section: "settings", settings: "computers" });
  });

  it("shows a section per kind: the server's why for a kind it doesn't offer, and nothing to set up for none", async () => {
    const { v2 } = server([view()]);
    const { host, section } = await open(v2);
    expect([...host.querySelectorAll("section[aria-label]")].map((s) => s.getAttribute("aria-label"))).toEqual(["Running now", "Your computers", "None", "Sandbox", "Desktop", "Phone", "Browser"]);
    expect(section("None").textContent).toContain("Nothing to set up");
    expect(section("None").querySelectorAll("li")).toHaveLength(0);
    expect(section("Phone").textContent).toContain(PHONE_WHY);
    expect(section("Phone").textContent).toContain("Not offered here");
    expect(section("Sandbox").textContent).not.toContain("Not offered here");
  });

  it("lists each provider under every kind it serves, with its keys as SecretRows by their KEY, and its why", async () => {
    const { v2 } = server([view()]);
    const { host, row, key } = await open(v2);
    for (const k of ["Sandbox", "Desktop"]) {
      const r = row(k, "E2B");
      expect(r, k).toBeTruthy();
      expect(r.textContent).toContain("Serves: sandbox, desktop");
      expect(key(r, "E2B_API_KEY").textContent).toContain("Missing");
      expect(r.textContent).toContain(E2B_WHY);
      expect(r.textContent).not.toContain("Ready");
    }
    const orgoKey = key(row("Desktop", "Orgo"), "ORGO_API_KEY");
    expect(orgoKey.textContent).toContain("Set");
    expect(orgoKey.textContent).toContain("Pasted here");
    expect(orgoKey.textContent).toContain("Changed");
    expect(row("Desktop", "Orgo").textContent).toContain("Ready");
    expect(row("Desktop", "Orgo").textContent).toContain("Serves: desktop");
    expect(row("Sandbox", "Docker").textContent).toContain("No key");
    // Required or not, from the provider's required full names.
    const k = row("Browser", "Kernel");
    expect([...k.querySelectorAll("li[data-secret]")].map((li) => li.getAttribute("data-secret"))).toEqual(["computer:kernel:KERNEL_API_KEY", "computer:kernel:KERNEL_REGION"]);
    expect([...k.querySelectorAll("li[data-secret] > span:first-child")].map((el) => el.firstChild?.textContent)).toEqual(["KERNEL_API_KEY", "KERNEL_REGION"]);
    expect(key(k, "KERNEL_API_KEY").textContent).not.toContain("Optional");
    expect(key(k, "KERNEL_REGION").textContent).toContain("Optional");
    expect(key(k, "KERNEL_REGION").querySelector("[data-state]")?.getAttribute("data-state")).toBe("optional-missing");
    expect(key(k, "KERNEL_API_KEY").querySelector("[data-state]")?.getAttribute("data-state")).toBe("missing");
    expect(host.textContent).not.toMatch(/computer:|workspace:/);
  });

  it("greys a key the server's environment holds, with nothing to paste over or remove", async () => {
    const { v2 } = server([view()]);
    const { row, key, button } = await open(v2);
    const env = key(row("Sandbox", "Daytona"), "DAYTONA_API_KEY");
    expect(env.getAttribute("data-source")).toBe("env");
    expect(env.textContent).toContain("Set in the environment");
    expect(button(env, /^(Paste|Replace|Remove)$/)).toBeUndefined();
  });

  it("says Metered on a metered provider with no link or figure, and the by-the-minute line under sandbox, desktop and phone", async () => {
    const { v2 } = server([view()]);
    const { row } = await open(v2);
    const orgoRow = row("Desktop", "Orgo");
    expect(orgoRow.querySelector("[data-metered]")?.textContent).toBe("Metered");
    expect(orgoRow.querySelectorAll("a")).toHaveLength(0);
    expect(orgoRow.textContent).not.toMatch(/\$|pricing/i);
    expect(orgoRow.textContent).toContain(METERED);
    // A browser bills by the session, not the minute: the word alone.
    expect(row("Browser", "Kernel").querySelector("[data-metered]")?.textContent).toBe("Metered");
    expect(row("Browser", "Kernel").textContent).not.toContain(METERED);
    expect(row("Sandbox", "Docker").querySelector("[data-metered]")).toBeNull();
    expect(row("Sandbox", "Docker").textContent).not.toContain("Metered");
  });

  it("pastes one key: sends only its KEY, reads the computers again, and leaves no value in the page", async () => {
    const { v2, calls } = server([view(false), view(true)], () => json(200, e2b(true)));
    const { host, row, key, click, type, submit } = await open(v2);
    await click(key(row("Sandbox", "E2B"), "E2B_API_KEY"), /^Paste$/);
    const form = row("Sandbox", "E2B").querySelector("form")!;
    expect(form.querySelector('input[name="E2B_API_KEY"]')!.getAttribute("type")).toBe("password");
    await type(form, "E2B_API_KEY", FAKE);
    await submit(form);
    const put = calls.filter((c) => c.method === "PUT");
    expect(put).toEqual([{ method: "PUT", path: "/v2/computers/e2b/keys", type: "application/json", body: { E2B_API_KEY: FAKE } }]);
    expect(calls.filter((c) => c.method === "GET")).toHaveLength(2);
    expect(row("Sandbox", "E2B").querySelector("form")).toBeNull();
    expect(key(row("Desktop", "E2B"), "E2B_API_KEY").textContent).toContain("Set");
    expect(row("Desktop", "E2B").textContent).toContain("Ready");
    expect(host.innerHTML).not.toContain(FAKE);
    expect([...host.querySelectorAll("input")].map((i) => i.value)).not.toContain(FAKE);
  });

  it("a key's form takes that key alone, and its row's buttons wait while it is open", async () => {
    const { v2, calls } = server([view()], () => json(200, kernel));
    const { row, key, click, button, type, submit } = await open(v2);
    await click(key(row("Browser", "Kernel"), "KERNEL_REGION"), /^Paste$/);
    const form = row("Browser", "Kernel").querySelector("form")!;
    expect([...form.querySelectorAll("input")].map((i) => i.name)).toEqual(["KERNEL_REGION"]);
    expect(button(row("Browser", "Kernel"), /^(Paste|Replace|Remove)$/)).toBeUndefined();
    await type(form, "KERNEL_REGION", FAKE);
    await submit(form);
    expect(calls.find((c) => c.method === "PUT")).toMatchObject({ path: "/v2/computers/kernel/keys", body: { KERNEL_REGION: FAKE } });
  });

  it("shows a refused save in the server's words, by key, and keeps the form open", async () => {
    const refusal = { error: { code: "invalid_request", message: "the keys were refused", retryable: false, fields: [{ field: "KERNEL_REGION", reason: "wrong_type", message: "KERNEL_REGION is a non-empty string, or null to remove it" }] } };
    const { v2 } = server([view()], () => json(422, refusal));
    const { row, key, click, type, submit } = await open(v2);
    await click(key(row("Browser", "Kernel"), "KERNEL_REGION"), /^Paste$/);
    const form = row("Browser", "Kernel").querySelector("form")!;
    await type(form, "KERNEL_REGION", "x");
    await submit(form);
    const alert = row("Browser", "Kernel").querySelector("form [role=alert]");
    expect(alert?.textContent).toBe("KERNEL_REGION is a non-empty string, or null to remove it");
    expect((row("Browser", "Kernel").querySelector('input[name="KERNEL_REGION"]') as HTMLInputElement).closest("label")!.contains(alert!)).toBe(true);
  });

  it("says a write refused off the owner's session in the server's words", async () => {
    const words = "only the owner's password session changes a secret";
    const { v2 } = server([view()], () => json(403, { error: { code: "forbidden", message: words, retryable: false } }));
    const { row, key, click, type, submit } = await open(v2);
    await click(key(row("Sandbox", "E2B"), "E2B_API_KEY"), /^Paste$/);
    const form = row("Sandbox", "E2B").querySelector("form")!;
    await type(form, "E2B_API_KEY", FAKE);
    await submit(form);
    expect(row("Sandbox", "E2B").querySelector("[role=alert]")?.textContent).toBe(`forbidden: ${words}`);
  });

  it("removes a saved key, after asking, by sending null", async () => {
    const { v2, calls } = server([view(true), view(false)], () => json(200, e2b(false)));
    const { row, key, click } = await open(v2);
    await click(key(row("Desktop", "Orgo"), "ORGO_API_KEY"), /^Remove$/);
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
    expect(row("Desktop", "Orgo").textContent).toContain("Remove ORGO_API_KEY saved on this server?");
    await click(row("Desktop", "Orgo").querySelector("[data-confirm]")!, /^Remove$/);
    expect(calls.filter((c) => c.method === "PUT")).toEqual([{ method: "PUT", path: "/v2/computers/orgo/keys", type: "application/json", body: { ORGO_API_KEY: null } }]);
    expect(calls.filter((c) => c.method === "GET")).toHaveLength(2);
  });

  it("offers a picked key (Orgo's workspace) by name from the server's choices once the key is saved, never as a paste, and saves the one picked", async () => {
    const WS = "computer:orgo:ORGO_WORKSPACE_ID";
    const picking = (saved: boolean): ComputerProvider => ({ ...orgo, secrets: [secret("orgo", "ORGO_API_KEY", true), secret("orgo", "ORGO_WORKSPACE_ID", saved)], picked: [WS] });
    const withOrgo = (p: ComputerProvider): Computers => ({ paired: [], kinds: [kind("desktop", [p])] });
    const options = [{ value: "ws-a", label: "Alpha team" }, { value: "ws-b", label: "Beta team" }];
    const { v2, calls } = server([withOrgo(picking(false)), withOrgo(picking(true))], () => json(200, picking(true)),
      [{ choices: [{ key: "ORGO_WORKSPACE_ID", options }] }, { choices: [{ key: "ORGO_WORKSPACE_ID", options, saved: "ws-b" }] }]);
    const { host, row, key, button, settle } = await open(v2);
    const orgoRow = () => row("Desktop", "Orgo");
    expect(button(key(orgoRow(), "ORGO_WORKSPACE_ID"), /^(Paste|Replace)$/), "a picked key is never pasted").toBeUndefined();
    expect(calls.filter((c) => c.path.endsWith("/choices")).map((c) => c.path)).toEqual(["/v2/computers/orgo/choices"]);
    const field = orgoRow().querySelector<HTMLButtonElement>('[data-choices="ORGO_WORKSPACE_ID"] button[aria-haspopup="listbox"]')!;
    expect(field.textContent).toContain("Pick one");
    expect(orgoRow().querySelector("[data-choice-note]")?.textContent).toBe("2 to pick from. Pick the one this server's computers use.");
    await act(async () => { field.click(); });
    await settle();
    const listed = [...document.querySelectorAll('[role="listbox"] [role="option"]')];
    expect(listed.map((o) => o.textContent), "names, never ids").toEqual(["Alpha team", "Beta team"]);
    await act(async () => { (listed[1] as HTMLElement).click(); });
    await settle();
    expect(calls.filter((c) => c.method === "PUT")).toEqual([{ method: "PUT", path: "/v2/computers/orgo/keys", type: "application/json", body: { ORGO_WORKSPACE_ID: "ws-b" } }]);
    // The page reads everything again: the key now set, and the choices with the saved one marked.
    expect(orgoRow().querySelector<HTMLButtonElement>('[data-choices="ORGO_WORKSPACE_ID"] button[aria-haspopup="listbox"]')!.textContent).toContain("Beta team");
    expect(orgoRow().querySelector("[data-choice-note]")?.textContent).toBe("Picked and saved on this server.");
    expect(host.textContent).not.toContain("ws-b");
  });

  it("says why there is no workspace to pick, and that the only one is used while none is picked", async () => {
    const WS = "computer:orgo:ORGO_WORKSPACE_ID";
    const picking: ComputerProvider = { ...orgo, secrets: [secret("orgo", "ORGO_API_KEY", true), secret("orgo", "ORGO_WORKSPACE_ID", false)], picked: [WS] };
    const none = server([{ paired: [], kinds: [kind("desktop", [picking])] }], undefined, [{ choices: [{ key: "ORGO_WORKSPACE_ID", why: "this Orgo key's account has no workspace: make one at orgo.ai" }] }]);
    const first = await open(none.v2);
    expect(first.row("Desktop", "Orgo").querySelector("[data-why]")?.textContent).toBe("this Orgo key's account has no workspace: make one at orgo.ai");
    act(() => root?.unmount()); document.body.innerHTML = "";
    const one = server([{ paired: [], kinds: [kind("desktop", [picking])] }], undefined, [{ choices: [{ key: "ORGO_WORKSPACE_ID", options: [{ value: "ws-a", label: "Alpha team" }] }] }]);
    const second = await open(one.v2);
    expect(second.row("Desktop", "Orgo").querySelector("[data-choice-note]")?.textContent).toBe("The only one, Alpha team, is used while none is picked.");
    // No key saved: no choices are read.
    act(() => root?.unmount()); document.body.innerHTML = "";
    const unsaved = server([{ paired: [], kinds: [kind("desktop", [{ ...picking, secrets: [secret("orgo", "ORGO_API_KEY", false), secret("orgo", "ORGO_WORKSPACE_ID", false)] }])] }]);
    const third = await open(unsaved.v2);
    expect(third.row("Desktop", "Orgo").querySelector("[data-choices]")).toBeNull();
    expect(unsaved.calls.some((c) => c.path.endsWith("/choices"))).toBe(false);
  });

  it("a picked key set in the environment: the picker is off and says that one is used; a saved one no longer offered: says so", async () => {
    const WS = "computer:orgo:ORGO_WORKSPACE_ID";
    const options = [{ value: "ws-a", label: "Alpha team" }, { value: "ws-b", label: "Beta team" }];
    const fromEnv: ComputerProvider = { ...orgo, secrets: [secret("orgo", "ORGO_API_KEY", true), secret("orgo", "ORGO_WORKSPACE_ID", true, "env")], picked: [WS] };
    const env = server([{ paired: [], kinds: [kind("desktop", [fromEnv])] }], undefined, [{ choices: [{ key: "ORGO_WORKSPACE_ID", options, saved: "ws-a" }] }]);
    const first = await open(env.v2);
    const envRow = first.row("Desktop", "Orgo");
    expect(envRow.querySelector<HTMLButtonElement>('[data-choices="ORGO_WORKSPACE_ID"] button[aria-haspopup="listbox"]')!.disabled).toBe(true);
    expect(envRow.querySelector("[data-choice-note]")?.textContent).toBe("Set in the environment where AgentRun starts, and that one is used: change ORGO_WORKSPACE_ID there.");
    act(() => root?.unmount()); document.body.innerHTML = "";
    const gone: ComputerProvider = { ...fromEnv, secrets: [secret("orgo", "ORGO_API_KEY", true), secret("orgo", "ORGO_WORKSPACE_ID", true)] };
    const stale = server([{ paired: [], kinds: [kind("desktop", [gone])] }], undefined, [{ choices: [{ key: "ORGO_WORKSPACE_ID", options }] }]);
    const second = await open(stale.v2);
    const staleRow = second.row("Desktop", "Orgo");
    expect(staleRow.querySelector<HTMLButtonElement>('[data-choices="ORGO_WORKSPACE_ID"] button[aria-haspopup="listbox"]')!.disabled).toBe(false);
    expect(staleRow.querySelector("[data-choice-note]")?.textContent).toBe("The ORGO_WORKSPACE_ID saved on this server is not one of these any more, and runs still ask for it: pick one.");
  });

  it("tests a provider: the server's passed with its detail, or failed with its why, wherever the provider shows", async () => {
    const REFUSED = "E2B refused the key: check E2B_API_KEY";
    const { v2, calls } = server([view(true)], (c) => json(200, c.path.endsWith("/orgo/test") ? { ok: true, detail: "Orgo answered: 3 computers on this account" } : { ok: false, why: REFUSED }));
    const { row, click } = await open(v2);
    await click(row("Desktop", "Orgo"), /^Test connection$/);
    expect(calls.filter((c) => c.method === "POST").at(-1), "a passing test reads the providers after").toMatchObject({ method: "POST", path: "/v2/computers/orgo/test" });
    expect(row("Desktop", "Orgo").querySelector("[data-test]")?.textContent).toMatch(/^Passed · .+ · Orgo answered: 3 computers on this account$/);
    await click(row("Sandbox", "E2B"), /^Test connection$/);
    for (const k of ["Sandbox", "Desktop"]) expect(row(k, "E2B").querySelector("[data-test]")?.textContent, k).toMatch(new RegExp(`^Failed · .+ · ${REFUSED}$`));
  });

  it("a passing test reads the providers again, so a refused key's last start the server cleared goes; a failing one reads nothing", async () => {
    const WORDS = "Orgo refused its key. Check the Orgo key in Settings.";
    const refused = view(true);
    refused.kinds = refused.kinds.map((one) => ({ ...one, providers: one.providers.map((p) => (p.id === "orgo" ? { ...orgo, last_start: { at: "2026-12-09T17:07:29.000Z", ok: false, words: WORDS } } : p)) }));
    let passes = false;
    const { v2, calls } = server([refused, view(true)], () => json(200, passes ? { ok: true, detail: "Orgo answered" } : { ok: false, why: WORDS }));
    const { row, click } = await open(v2);
    const reads = () => calls.filter((c) => c.method === "GET" && c.path.endsWith("/v2/computers")).length;
    expect(reads()).toBe(1);
    await click(row("Desktop", "Orgo"), /^Test connection$/);
    expect(reads(), "a failing test reads nothing again").toBe(1);
    expect(row("Desktop", "Orgo").querySelector("[data-last-start]")?.textContent).toContain(WORDS);
    passes = true;
    await click(row("Desktop", "Orgo"), /^Test connection$/);
    expect(reads(), "a passing test reads the providers again").toBe(2);
    expect(row("Desktop", "Orgo").querySelector("[data-last-start]")).toBeNull();
    expect(row("Desktop", "Orgo").querySelector("[data-test]")?.textContent).toMatch(/^Passed · .+ · Orgo answered$/);
  });

  it("says on a ready provider's row that its last start failed, when, and why in the server's words; one whose last start worked, or with none kept, says nothing", async () => {
    const WORDS = "Orgo couldn't be reached. Try again, or pick another place in Settings.";
    const AT = "2026-12-09T17:07:29.000Z";
    const failing: ComputerProvider = { ...orgo, last_start: { at: AT, ok: false, words: WORDS } };
    const started: ComputerProvider = { ...daytona, last_start: { at: AT, ok: true, words: null } };
    const v = view(true);
    v.kinds = v.kinds.map((one) => ({ ...one, providers: one.providers.map((p) => (p.id === "orgo" ? failing : p.id === "daytona" ? started : p)) }));
    const { v2 } = server([v]);
    const { row } = await open(v2);
    const orgoRow = row("Desktop", "Orgo");
    expect(orgoRow.textContent, "still ready: its keys are saved").toContain("Ready");
    expect(orgoRow.textContent).toContain("Last start failed");
    expect(orgoRow.querySelector("[data-last-start]")?.textContent).toBe(`Last start failed ${when(AT)}: ${WORDS}`);
    for (const [k, name] of [["Sandbox", "Daytona"], ["Sandbox", "E2B"]] as const) {
      const quiet = row(k, name);
      expect(quiet.querySelector("[data-last-start]"), name).toBeNull();
      expect(quiet.textContent, name).not.toContain("Last start failed");
    }
  });

  it("on a server whose runner runs in a process of its own, says on a dial provider's row that no run here can use it, in the server's words, and its test fails in them", async () => {
    const APART = "no run on this server can use Fly Machines: its machines dial this server, and its runner runs in a process of its own, with no attach hub to take their socket: start the image with the server options alone, without server-and-runner (outside the image: agentrun-serve without --no-runner)";
    const fly: ComputerProvider = { id: "fly", name: "Fly Machines", metered: true, secrets: [secret("fly", "FLY_API_TOKEN", true), secret("fly", "FLY_APP", true)], required: ["computer:fly:FLY_API_TOKEN", "computer:fly:FLY_APP"], ready: true, last_start: null, runs_refused: APART, ...NO_SHELL };
    const apart = view(true);
    apart.kinds = apart.kinds.map((one) => (one.kind === "sandbox" ? { ...one, providers: [...one.providers, fly] } : one));
    const { v2, calls } = server([apart], () => json(200, { ok: false, why: APART }));
    const { row, click } = await open(v2);
    const flyRow = row("Sandbox", "Fly Machines");
    expect(flyRow.textContent).toContain("No run here can use it");
    expect(flyRow.querySelector("[data-runs-refused]")?.textContent).toBe(APART);
    expect(row("Sandbox", "E2B").querySelector("[data-runs-refused]"), "a provider its runs can use says nothing").toBeNull();
    expect(row("Sandbox", "E2B").textContent).not.toContain("No run here can use it");
    await click(flyRow, /^Test connection$/);
    expect(calls.at(-1)).toMatchObject({ method: "POST", path: "/v2/computers/fly/test" });
    const said = row("Sandbox", "Fly Machines").querySelector("[data-test]")?.textContent ?? "";
    expect(said.startsWith("Failed · ") && said.endsWith(` · ${APART}`), said).toBe(true);
  });

  it("offers Test connection only to a provider whose keys are saved: none to one with no key, or with a required key missing", async () => {
    const optional: ComputerProvider = { id: "opt", name: "Opt", metered: false, secrets: [secret("opt", "OPT_TOKEN", false)], required: [], ready: true, last_start: null, runs_refused: null, ...NO_SHELL };
    const { v2, calls } = server([{ paired: [], kinds: [kind("sandbox", [docker, e2b(false), daytona, optional]), kind("browser", [kernel])] }]);
    const { row, button } = await open(v2);
    // Docker has no key: its Ready says whether this machine's daemon answers.
    expect(button(row("Sandbox", "Docker"), /^Test connection$/)).toBeUndefined();
    // E2B's and Kernel's required key is missing: their Not ready names it.
    expect(button(row("Sandbox", "E2B"), /^Test connection$/)).toBeUndefined();
    expect(button(row("Browser", "Kernel"), /^Test connection$/)).toBeUndefined();
    // Only optional keys, none saved: there is no account to test.
    expect(button(row("Sandbox", "Opt"), /^Test connection$/)).toBeUndefined();
    // A key from the environment counts as saved.
    expect(button(row("Sandbox", "Daytona"), /^Test connection$/)).toBeTruthy();
    expect(calls.some((c) => c.path.endsWith("/test"))).toBe(false);
  });

  it("drops a test's answer that lands after a key was saved: it answered for the key before", async () => {
    let answer!: (r: Response) => void;
    const { v2 } = server([view(true)], (c) => (c.path.endsWith("/test") ? new Promise<Response>((r) => { answer = r; }) : json(200, e2b(true))));
    const p = await open(v2);
    await p.click(p.row("Sandbox", "E2B"), /^Test connection$/);
    expect(p.button(p.row("Sandbox", "E2B"), /^Testing…$/)).toBeTruthy();
    await p.click(p.key(p.row("Sandbox", "E2B"), "E2B_API_KEY"), /^Replace$/);
    await p.type(p.row("Sandbox", "E2B"), "E2B_API_KEY", FAKE);
    await p.submit(p.row("Sandbox", "E2B").querySelector("form")!);
    await act(async () => answer(json(200, { ok: true, detail: "E2B answered for the old key" })));
    await p.settle();
    expect(p.row("Sandbox", "E2B").querySelector("[data-test]")).toBeNull();
    expect(p.button(p.row("Sandbox", "E2B"), /^Test connection$/)).toBeTruthy();
  });

  it("offers Test connection once a provider's key is saved, and drops a result its keys have since changed", async () => {
    const { v2, calls } = server([view(), view(true), view(true)], (c) => (c.path.endsWith("/test") ? json(200, { ok: true, detail: "E2B answered" }) : json(200, e2b(true))));
    const p = await open(v2);
    expect(p.button(p.row("Sandbox", "E2B"), /^Test connection$/)).toBeUndefined();
    await p.click(p.key(p.row("Sandbox", "E2B"), "E2B_API_KEY"), /^Paste$/);
    await p.type(p.row("Sandbox", "E2B"), "E2B_API_KEY", FAKE);
    await p.submit(p.row("Sandbox", "E2B").querySelector("form")!);
    await p.click(p.row("Sandbox", "E2B"), /^Test connection$/);
    expect(calls.filter((c) => c.method === "POST").at(-1), "a passing test reads the providers after").toMatchObject({ method: "POST", path: "/v2/computers/e2b/test" });
    expect(p.row("Sandbox", "E2B").querySelector("[data-test]")?.textContent).toMatch(/^Passed · .+ · E2B answered$/);
    await p.click(p.key(p.row("Sandbox", "E2B"), "E2B_API_KEY"), /^Replace$/);
    await p.type(p.row("Sandbox", "E2B"), "E2B_API_KEY", FAKE);
    await p.submit(p.row("Sandbox", "E2B").querySelector("form")!);
    expect(p.row("Sandbox", "E2B").querySelector("[data-test]")).toBeNull();
  });

  it("off the owner's password session, says once how to change keys and offers no key input, Paste or Remove", async () => {
    const { v2 } = server([view(true)]);
    const { host, row, button } = await open(v2, false);
    const status = [...host.querySelectorAll("[role=status]")];
    expect(status.map((s) => s.textContent)).toEqual([SIGN_IN_TO_CHANGE]);
    expect(host.querySelectorAll("input")).toHaveLength(0);
    expect(button(host, /^(Paste|Replace|Remove)$/)).toBeUndefined();
    // The keys are still read out by name, and a test still runs: it changes nothing.
    expect(row("Desktop", "Orgo").textContent).toContain("ORGO_API_KEY");
    expect(button(row("Desktop", "Orgo"), /^Test connection$/)).toBeTruthy();
  });

  it("on the owner's password session, has no sign-in note", async () => {
    const { v2 } = server([view()]);
    const { host } = await open(v2);
    expect(host.textContent).not.toContain(SIGN_IN_TO_CHANGE);
  });

  it("pairs a computer: shows the code, this server's address and the countdown, reads the computers again while it is up, names the computer that used it, and lists it once, in its own section, as its hello says", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"], now: Date.parse("2026-11-12T10:00:00.000Z") });
    try {
      const withDesk: Computers = { ...view(), paired: [DESK], kinds: view().kinds.map((k) => (k.kind === "desktop" ? { ...k, providers: [...k.providers, DESK_PROVIDER] } : k)) };
      const { v2, calls } = server([view(), view(), withDesk], () => json(201, { id: "pairing-mine", code: "K7PD-W3QX", expires_at: "2026-11-12T10:10:00.000Z" }));
      const { section, click, settle } = await open(v2);
      const mine = section("Your computers");
      expect(mine.textContent).toContain("None paired yet");
      await click(mine, /^Pair a computer$/);
      expect(calls.at(-1)).toMatchObject({ method: "POST", path: "/v2/computers/pairings" });
      expect(mine.querySelector("[data-code]")?.textContent).toBe("K7PD-W3QX");
      expect(mine.querySelector("[data-address]")?.textContent).toBe(window.location.origin);
      expect(mine.querySelector("[data-countdown]")?.textContent).toBe("10:00");
      const tick = async (ms: number) => { await act(async () => { vi.advanceTimersByTime(ms); }); await settle(); };
      await tick(2_000);
      expect(calls.filter((c) => c.method === "GET")).toHaveLength(2);
      expect(mine.querySelector("[data-countdown]")?.textContent).toBe("9:58");
      await tick(2_000);
      expect(mine.querySelector("[data-code]")).toBeNull();
      expect(mine.querySelector("[role=status]")?.textContent).toBe("Paired desk-1.");
      const row = mine.querySelector('[data-paired="cmp-abc"]')!;
      expect(row.textContent).toContain("Online");
      expect(row.querySelector("[data-machine]")?.textContent).toBe("Desktop · Acme Book 14 · windows 11 · x86_64 · screen 1920×1080 at 1x");
      expect(row.querySelector("[data-offers]")?.textContent).toBe("Offers screen, input.pointer, input.keys · ui.tree off: no accessibility grant");
      expect(row.querySelector("[data-held-until]")).toBeNull();
      expect([...section("Desktop").querySelectorAll("[data-provider]")].map((el) => el.textContent)).toEqual(["E2B", "Orgo"]);
      expect(section("Desktop").textContent).toContain("Also served by your computers: desk-1 (windows).");
      await tick(10_000);
      expect(calls.filter((c) => c.method === "GET"), "no reads once the code is used").toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("on a server whose runner runs in a process of its own, says with the code, and on the computer it paired, that no run here can use a paired computer, in the server's words", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"], now: Date.parse("2026-11-12T10:00:00.000Z") });
    try {
      const APART = "no run on this server can use a paired computer: its runner runs in a process of its own and relays no computer's socket: give the runner AGENTRUN_PUBLIC_URL (this server's public address), or start the image with the server options alone, without server-and-runner (outside the image: agentrun-serve without --no-runner)";
      const apart: PairedComputer = { ...DESK, runs_refused: APART };
      const { v2 } = server([view(), view(), { ...view(), paired: [apart] }], () => json(201, { id: "pairing-mine", code: "K7PD-W3QX", expires_at: "2026-11-12T10:10:00.000Z", runs_refused: APART }));
      const { section, click, settle } = await open(v2);
      const mine = section("Your computers");
      await click(mine, /^Pair a computer$/);
      expect(mine.querySelector("[data-pairing] [data-runs-refused]")?.textContent, "said with the code, before it pairs").toBe(APART);
      const tick = async (ms: number) => { await act(async () => { vi.advanceTimersByTime(ms); }); await settle(); };
      await tick(2_000);
      await tick(2_000);
      expect(mine.querySelector("[data-code]"), "the code was used").toBeNull();
      const row = mine.querySelector('[data-paired="cmp-abc"]')!;
      expect(row.textContent).toContain("No run here can use it");
      expect(row.querySelector("[data-runs-refused]")?.textContent).toBe(APART);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps its own code up when a second tab's pairing adds a computer, and names only the computer its own code made", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"], now: Date.parse("2026-11-12T10:00:00.000Z") });
    try {
      const other: PairedComputer = { ...DESK, id: "cmp-other", name: "other-tab-pc", pairing: "pairing-other" };
      const withOther: Computers = { ...view(), paired: [other] };
      const withBoth: Computers = { ...view(), paired: [other, DESK] };
      const { v2 } = server([view(), withOther, withBoth], () => json(201, { id: "pairing-mine", code: "K7PD-W3QX", expires_at: "2026-11-12T10:10:00.000Z" }));
      const { section, click, settle } = await open(v2);
      const mine = section("Your computers");
      await click(mine, /^Pair a computer$/);
      const tick = async (ms: number) => { await act(async () => { vi.advanceTimersByTime(ms); }); await settle(); };
      await tick(2_000);
      expect(mine.querySelector('[data-paired="cmp-other"]'), "the other tab's computer is listed").not.toBeNull();
      expect(mine.querySelector("[data-code]")?.textContent, "this tab's code is still up").toBe("K7PD-W3QX");
      expect(mine.textContent).not.toContain("Paired other-tab-pc.");
      await tick(2_000);
      expect(mine.querySelector("[data-code]")).toBeNull();
      expect(mine.querySelector("[role=status]")?.textContent).toBe("Paired desk-1.");
    } finally {
      vi.useRealTimers();
    }
  });

  it("says a paired computer offline and how to bring it back, the run that holds one and the deadline its hold ends by, and removes one after asking", async () => {
    const held = { ...DESK, held_by_run: "0190f0aa-0000-7000-8000-00000000beef", held_until: "2026-11-12T11:00:00.000Z" };
    // A feature value of a shape the page does not know (an older server, a driver's malformed hello) is skipped, never a crash.
    // One whose driver serves no kind says so in the server's words.
    const UNSERVED = "old-desk's driver serves no kind: it says desktop but declares no input.pointer, input.keys: update the driver on old-desk";
    const away: PairedComputer = { ...DESK, id: "cmp-old", name: "old-desk", serves: [], unserved: UNSERVED, online: false, seen_at: null, features: { ...DESK.features, broken: null } as unknown as PairedComputer["features"] };
    const { v2, calls } = server([{ ...view(), paired: [held, away] }, { ...view(), paired: [held] }], () => new Response(null, { status: 204 }));
    const { section, click } = await open(v2);
    const mine = section("Your computers");
    const row = (id: string) => mine.querySelector(`[data-paired="${id}"]`);
    expect(row("cmp-abc")!.textContent).toContain("In use by run 0000beef");
    expect(row("cmp-abc")!.querySelector("[data-held-until]")?.textContent).toMatch(/^The run's hold ends by .+, released or not\.$/);
    expect(row("cmp-old")!.textContent).toContain("Offline");
    expect(row("cmp-old")!.querySelector("[data-offers]")?.textContent).toBe("Offers screen, input.pointer, input.keys · ui.tree off: no accessibility grant");
    expect(row("cmp-old")!.textContent).toContain("Open its driver on that computer: it dials this server.");
    expect(row("cmp-abc")!.querySelector("[data-unserved]")).toBeNull();
    expect(row("cmp-abc")!.querySelector("[data-runs-refused]"), "its runs can use it").toBeNull();
    expect(row("cmp-old")!.textContent).toContain("No agent can use it");
    expect(row("cmp-old")!.querySelector("[data-unserved]")?.textContent).toBe(UNSERVED);
    await click(row("cmp-old")!, /^Remove$/);
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    expect(row("cmp-old")!.querySelector("[data-confirm]")?.textContent).toContain("Remove old-desk?");
    await click(row("cmp-old")!.querySelector("[data-confirm]")!, /^Remove$/);
    expect(calls.filter((c) => c.method === "DELETE")).toMatchObject([{ path: "/v2/computers/cmp-old", body: undefined }]);
    expect(calls.filter((c) => c.method === "GET")).toHaveLength(2);
    expect(row("cmp-old")).toBeNull();
  });

  it("names the runner a relayed computer's holding run is on, and says the server's note of a refused relay in its words instead of the offline hint", async () => {
    const relayed: PairedComputer = { ...DESK, held_by_run: "0190f0aa-0000-7000-8000-00000000beef", held_until: "2026-11-12T11:00:00.000Z", held_on: "runner-b" };
    const NOTE = "runner runner-b, which holds it, restarted since, and the hold was its earlier process's: it comes back to this server at its next dial, within 60 s, and the run's next claim takes it again";
    const refused: PairedComputer = { ...DESK, id: "cmp-late", name: "late-desk", online: false, hold_note: NOTE };
    const { v2 } = server([{ ...view(), paired: [relayed, refused] }], () => new Response(null, { status: 204 }));
    const { section } = await open(v2);
    const mine = section("Your computers");
    const row = (id: string) => mine.querySelector(`[data-paired="${id}"]`)!;
    expect(row("cmp-abc").textContent).toContain("In use by run 0000beef on runner-b");
    expect(row("cmp-abc").querySelector("[data-hold-note]"), "nothing went wrong").toBeNull();
    expect(row("cmp-late").querySelector("[data-hold-note]")?.textContent).toBe(NOTE);
    expect(row("cmp-late").textContent).toContain("Offline");
    expect(row("cmp-late").textContent, "the note says what to do").not.toContain("Open its driver on that computer: it dials this server.");
  });

  it("says a failed read in the server's words, and reads again on Try again", async () => {
    const down = json(500, { error: { code: "internal", message: "the store is busy", retryable: true } });
    const { v2, calls } = server([down, view()]);
    const { host, click, section } = await open(v2);
    expect(host.querySelector("[role=alert]")?.textContent).toContain("The computers could not be read: internal: the store is busy");
    await click(host, /^Try again$/);
    expect(calls.filter((c) => c.method === "GET")).toHaveLength(2);
    expect(section("Sandbox")).toBeTruthy();
  });
});

// Running now, over GET /v2/computers/running: each run still going whose agent has a computer, as GET /v2/runs/{run_id}
// answers it, newest first. A row says the run's status as every run list does (StatusBadge), its title, its agent, the
// kind and the provider's name, You drive while its owner has it, and a held run's hold, and opens the run. It is read
// when the page opens and every RUNNING_POLL_MS after while the page is shown, one read at a time.
describe("Settings → Computers: Running now", () => {
  const going = (id: string, more: Partial<RunningRun> = {}): RunningRun => ({
    run_id: id, agent_id: "fare-watch", kind: "agentic", title: "Find the cheapest nonstop", status: "working", state: "working", created_at: "2026-11-12T10:02:11.000Z",
    computer: { kind: "desktop", provider: "e2b", state: "ready" }, ...more,
  }) as RunningRun;
  const rowsOf = (host: Element) => [...host.querySelectorAll('section[aria-label="Running now"] li[data-running]')] as HTMLElement[];
  const chipsOf = (row: Element) => [...row.querySelectorAll("span.caps")].map((c) => c.textContent);
  async function mount(v2: ReturnType<typeof createClient>) {
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(ComputersPage, { v2, writable: true })));
    const settle = async (ms = 0) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    await settle();
    return { host, settle };
  }
  afterEach(() => { vi.useRealTimers(); Object.defineProperty(document, "hidden", { configurable: true, get: () => false }); });

  it("says so when no run with a computer is going", async () => {
    const { v2 } = server([view(true)]);
    const p = await open(v2);
    expect(p.section("Running now").textContent).toContain("No run with a computer is going now.");
    expect(rowsOf(p.host)).toHaveLength(0);
  });

  it("each row says the run's status as the run lists do, its agent, kind and provider, who drives and its hold, and opens the run", async () => {
    const { v2 } = server([view(true)], undefined, undefined, [[
      going("run_AAAA1111", { status: "input_required", state: "waiting", computer: { kind: "phone", provider: "phone-harness", state: "taken_over" }, title: "Check me in", agent_id: "trip-prep" }),
      going("run_BBBB2222"),
      going("run_CCCC3333", { status: "input_required", state: "idle" }),
      going("run_DDDD4444", { status: "queued", computer: { kind: "desktop", provider: "e2b", state: "starting" } }),
      going("run_EEEE5555", { title: "Run the notebook", agent_id: "lab", status: "queued", computer: { kind: "sandbox", provider: "docker", state: "starting" } }),
      going("run_FFFF6666", { computer: { kind: "desktop", provider: "orgo", state: "ready", held: { state: "waiting", minutes: 15, until: "2026-11-12T10:20:00.000Z" } } }),
    ]]);
    const p = await open(v2);
    const rows = rowsOf(p.host);
    expect(rows.map((li) => li.dataset.running)).toEqual(["run_AAAA1111", "run_BBBB2222", "run_CCCC3333", "run_DDDD4444", "run_EEEE5555", "run_FFFF6666"]);
    // A taken-over phone of a run waiting on its person; a provider the page has no name for is said by its id.
    expect(rows[0]!.textContent).toContain("Check me in");
    expect(rows[0]!.textContent).toContain("trip-prep · Phone · phone-harness");
    expect(chipsOf(rows[0]!)).toEqual(["Needs you", "You drive"]);
    // A working desktop: the provider by the name Settings → Computers lists it under.
    expect(rows[1]!.textContent).toContain("fare-watch · Desktop · E2B");
    expect(chipsOf(rows[1]!)).toEqual(["Working"]);
    // A stopped run is Stopped, as the run lists say it, never "waiting".
    expect(chipsOf(rows[2]!)).toEqual(["Resting"]);
    // One status a row: a queued desktop says it once.
    expect(chipsOf(rows[3]!)).toHaveLength(1);
    expect(rows[4]!.textContent).toContain("lab · Sandbox · Docker");
    expect(rows[5]!.textContent).toMatch(/Held for you until \d{1,2}:20/);
    // The row is one link, to the run.
    expect([...rows[0]!.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(["#/runs/run_AAAA1111"]);
  });

  it("a triggered run's title is cut at its trigger's payload, as the run lists cut it", async () => {
    const { v2 } = server([view(true)], undefined, undefined, [[going("run_AAAA1111", { title: "Triage the lead <trigger-payload>{\"email\":\"x\"}</trigger-payload>", trigger: { id: "t1", firing_key: "f1" } })]]);
    const p = await open(v2);
    const title = rowsOf(p.host)[0]!.querySelector("a span span")!.textContent;
    expect(title).not.toContain("trigger-payload");
    expect(title).toContain("Triage the lead");
  });

  it("reads again every RUNNING_POLL_MS: a run that started shows, one that ended goes; gone from the page, it reads no more", async () => {
    vi.useFakeTimers();
    const { v2, counts } = server([view(true)], undefined, undefined, [[going("run_AAAA1111")], [going("run_BBBB2222", { title: "Another" }), going("run_AAAA1111")], []]);
    const { host, settle } = await mount(v2);
    expect(rowsOf(host).map((li) => li.dataset.running)).toEqual(["run_AAAA1111"]);
    await settle(RUNNING_POLL_MS);
    expect(rowsOf(host).map((li) => li.dataset.running)).toEqual(["run_BBBB2222", "run_AAAA1111"]);
    await settle(RUNNING_POLL_MS);
    expect(host.querySelector('section[aria-label="Running now"]')!.textContent).toContain("No run with a computer is going now.");
    expect(counts.runningReads).toBe(3);
    act(() => root!.unmount()); root = undefined;
    await vi.advanceTimersByTimeAsync(RUNNING_POLL_MS * 3);
    expect(counts.runningReads).toBe(3);
  });

  it("reads nothing while the page is hidden, and reads at once when it is shown again", async () => {
    vi.useFakeTimers();
    const { v2, counts } = server([view(true)], undefined, undefined, [[going("run_AAAA1111")]]);
    const { settle } = await mount(v2);
    expect(counts.runningReads).toBe(1);
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
    await settle(RUNNING_POLL_MS * 3);
    expect(counts.runningReads).toBe(1);
    Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await settle();
    expect(counts.runningReads).toBe(2);
  });

  it("starts no read while one is pending: a slow answer is the one shown", async () => {
    vi.useFakeTimers();
    let late!: (runs: RunningRun[]) => void;
    const slow = new Promise<RunningRun[]>((resolve) => { late = resolve; });
    const { v2, counts } = server([view(true)], undefined, undefined, [slow, [going("run_NEXT0000")]]);
    const { host, settle } = await mount(v2);
    await settle(RUNNING_POLL_MS * 3);
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(counts.runningReads).toBe(1);
    await act(async () => { late([going("run_SLOW0000")]); });
    await settle();
    expect(rowsOf(host).map((li) => li.dataset.running)).toEqual(["run_SLOW0000"]);
    await settle(RUNNING_POLL_MS);
    expect(counts.runningReads).toBe(2);
    expect(rowsOf(host).map((li) => li.dataset.running)).toEqual(["run_NEXT0000"]);
  });

  it("a read that fails says so in the server's words and keeps the list it had; the rest of the page still shows", async () => {
    vi.useFakeTimers();
    const refused = json(503, { error: { code: "unavailable", message: "the store is busy", retryable: true } });
    const { v2 } = server([view(true)], undefined, undefined, [[going("run_AAAA1111")], refused]);
    const { host, settle } = await mount(v2);
    await settle(RUNNING_POLL_MS);
    const section = host.querySelector('section[aria-label="Running now"]')!;
    expect(section.querySelector('[role="alert"]')!.textContent).toContain("The running computers could not be read");
    expect(section.querySelector('[role="alert"]')!.textContent).toContain("the store is busy");
    expect(rowsOf(host).map((li) => li.dataset.running)).toEqual(["run_AAAA1111"]);
    expect(host.querySelector('section[aria-label="Sandbox"]')).toBeTruthy();
  });

  it("a row says in words why its run stands so, in two lines at most", async () => {
    const { v2 } = server([view(true)], undefined, undefined, [[going("run_AAAA1111", { status: "input_required", state: "idle", pending: { kind: "stopped" } as RunningRun["pending"] })]]);
    const p = await open(v2);
    const why = rowsOf(p.host)[0]!.querySelector("[data-run-why]");
    expect(why?.textContent).toBe("It was stopped. Write to it to go on.");
    expect(why?.className).toContain("line-clamp-2");
  });

  it("a row of a run at work, or completed with no wake, writes no sentence", async () => {
    const { v2 } = server([view(true)], undefined, undefined, [[going("run_AAAA1111"), going("run_BBBB2222", { status: "completed", state: "idle" })]]);
    const p = await open(v2);
    expect(rowsOf(p.host)).toHaveLength(2);
    expect(p.section("Running now").querySelector("[data-run-why]")).toBeNull();
  });
});
