import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { AgentEditor } from "./AgentEditor";
import { type Agent, toolOffers } from "@/lib/agentForm";
import { SERVED_AGENT } from "@/test/agent";
import { placesOf } from "@/lib/place";

// The editor's Computer step: where the agent's runs execute and what they drive. It comes before Tools (the
// computer decides the tools), and a pick there is saved as definition.computer, the setting the server keeps place as
// a view of.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; });

const places = placesOf({ places: { modes: ["runner", "sandbox"], default_place: { mode: "runner" }, boxes: [{ id: "docker", available: true }] } });
const tools = toolOffers([{ name: "read", available: true, harnesses: ["pi", "claude-agent", "codex", "opencode"] }, { name: "bash", available: true, sandbox_only: true, harnesses: ["pi"] }]);
const caps = { harnesses: [{ id: "pi", available: true }], thinking: ["low"], tools, places };
const agent = (definition: Record<string, unknown> = {}): Agent => ({
  ...SERVED_AGENT, agent_id: "computed", kind: "agentic", revision: "rv1", revisions: 1, archived_at: null,
  definition: { version: 1, name: "Computed", instructions: "Probe.", harness: "pi", skills: [], tools: ["read"], ...definition },
});

function mount(props: Record<string, unknown>) {
  let saved: Record<string, unknown> | undefined;
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(createElement(AgentEditor, { onSave: async (f: Record<string, unknown>) => { saved = f; return null; }, ...props } as never)));
  const click = (el: Element | null | undefined) => act(() => { (el as HTMLElement).click(); });
  const input = (sel: string) => host.querySelector(sel) as HTMLInputElement | null;
  const save = () => act(async () => { [...host.querySelectorAll("button")].find((b) => /^Save/.test(b.textContent ?? ""))!.click(); });
  const rail = () => [...host.querySelectorAll('nav[aria-label="Agent settings sections"] ul li')].map((li) => li.textContent ?? "");
  return { host, click, input, save, rail, saved: () => saved };
}

describe("AgentEditor, the Computer step", () => {
  it("comes after General and before Tools", () => {
    const { rail } = mount({ agent: agent(), caps, step: "computer" });
    const names = rail().map((text) => /^\d*\s*(General|Computer|Tools|Model & runtime|History)/.exec(text)?.[1] ?? text);
    expect(names.indexOf("Computer")).toBe(names.indexOf("General") + 1);
    expect(names.indexOf("Tools")).toBe(names.indexOf("Computer") + 1);
  });

  it("holds where the agent runs; the Settings step no longer does", () => {
    const computer = mount({ agent: agent(), caps, step: "computer" });
    expect(computer.host.querySelector('[aria-label="Where it runs"]')).not.toBeNull();
    act(() => root?.unmount()); document.body.innerHTML = "";
    const settings = mount({ agent: agent(), caps, step: "settings" });
    expect(settings.host.querySelector('[aria-label="Where it runs"]')).toBeNull();
  });

  it("a sandbox picked is saved as the computer: sandbox on that box's provider", async () => {
    const { click, input, save, saved } = mount({ agent: agent(), caps, step: "computer" });
    click(input('input[name="place"][value="sandbox"]'));
    await save();
    expect(saved()).toMatchObject({ computer: { kind: "sandbox", provider: "docker" } });
  });

  it("the server picked is saved as the computer none", async () => {
    const { click, input, save, saved } = mount({ agent: agent({ place: { mode: "sandbox", box: "docker" }, computer: { kind: "sandbox", provider: "docker" }, tools: ["read", "bash"] }), caps, step: "computer" });
    click(input('input[name="place"][value="runner"]'));
    await save();
    expect(saved()).toMatchObject({ computer: { kind: "none" } });
  });

  it("is not offered to a workflow agent, which runs on the runner", () => {
    const { rail } = mount({ agent: { ...agent(), kind: "workflow", definition: { version: 1, name: "Flow", skills: [], tools: [], workflow: { version: 1, root: { node: "chain", steps: [] } } } }, caps, step: "workflow" });
    expect(rail().some((text) => text.includes("Computer"))).toBe(false);
  });

  // The kind cards, each kind's providers and "The loop gets …" read the server's computers list (capabilities.computers,
  // the same list GET /v2/computers answers). The words below are this fixture's; the console shows the server's.
  const KINDS = [
    { kind: "none", offered: true, groups: [], tools: ["read", "write", "edit", "bash"], settings: [], record: { available: false, why: "fixture: no computer" }, providers: [] },
    { kind: "sandbox", offered: true, groups: ["exec", "files", "processes"], tools: ["read", "write", "edit", "bash", "bash_background"], settings: ["image", "persistent", "gpu"], record: { available: false, why: "fixture: a sandbox has no screen to record" }, providers: [
      { id: "docker", name: "Docker", secrets: [], required: [], ready: true, metered: false },
      { id: "daytona", name: "Daytona", secrets: [{ name: "computer:daytona:DAYTONA_API_KEY", set: true, source: "console", changed_at: null }], required: ["computer:daytona:DAYTONA_API_KEY"], ready: false, why: "fixture: Daytona can't mount this server's run folders" },
    ] },
    { kind: "desktop", offered: true, groups: ["screen", "input.pointer", "input.keys"], tools: ["read", "write", "edit", "bash", "screen.shot", "input.actions"], settings: ["image", "persistent", "surface", "exec", "record"], record: { available: true }, providers: [
      { id: "orgo", name: "Orgo", secrets: [{ name: "computer:orgo:ORGO_API_KEY", set: true, source: "console", changed_at: null }], required: ["computer:orgo:ORGO_API_KEY"], ready: true, metered: true },
      { id: "e2b", name: "E2B", secrets: [{ name: "computer:e2b:E2B_API_KEY", set: false, source: null, changed_at: null }], required: ["computer:e2b:E2B_API_KEY"], ready: false, why: "fixture: E2B needs E2B_API_KEY saved" },
    ] },
    { kind: "phone", offered: true, groups: ["screen", "input.touch", "apps"], tools: ["read", "screen.shot", "input.actions"], settings: ["image", "persistent", "surface", "exec", "record"], record: { available: true }, providers: [
      { id: "phone-harness", name: "Phone harness", secrets: [{ name: "computer:phone-harness:PHONE_HARNESS_API_KEY", set: false, source: null, changed_at: null }], required: ["computer:phone-harness:PHONE_HARNESS_API_KEY"], ready: false, why: "fixture: Phone harness needs PHONE_HARNESS_API_KEY saved" },
    ] },
    { kind: "browser", offered: false, why: "fixture: no provider of a browser computer can run here", groups: ["cdp"], tools: [], settings: ["image", "persistent", "record"], record: { available: true }, providers: [] },
  ];
  const listed = { ...caps, computers: KINDS };
  const card = (host: HTMLElement, kind: string) => host.querySelector(`[data-kind="${kind}"]`) as HTMLElement | null;
  const kindRadio = (host: HTMLElement, kind: string) => host.querySelector(`input[name="computer-kind"][value="${kind}"]`) as HTMLInputElement | null;
  const providerRadio = (host: HTMLElement, id: string) => host.querySelector(`input[name="computer-provider"][value="${id}"]`) as HTMLInputElement | null;

  it("updates the shell tool's provider icon with the unsaved sandbox choice, leaving file tools generic", () => {
    const computers = KINDS.map((k) => k.kind === "sandbox" ? { ...k, providers: k.providers.map((p) => ({ ...p, ready: true })) } : k);
    const { host, click } = mount({ agent: agent({ computer: { kind: "sandbox", provider: "docker" }, place: { mode: "sandbox", box: "docker" }, tools: ["read", "bash"] }), caps: { ...listed, computers }, step: "tools" });
    const step = (name: string) => click([...host.querySelectorAll('nav[aria-label="Agent settings sections"] ul button')].find((b) => b.textContent?.includes(name)));
    const shell = () => host.querySelector('[data-tool-card="bash"]')!;
    expect(shell().querySelector('[data-provider-icon="docker"]')).not.toBeNull();
    expect(host.querySelector('[data-tool-card="read"] img')).toBeNull();
    step("Computer");
    click(providerRadio(host, "daytona"));
    step("Tools");
    expect(shell().querySelector('[data-provider-icon="daytona"]')).not.toBeNull();
    expect(shell().querySelector('[data-provider-icon="docker"]')).toBeNull();
    expect(host.querySelector('[data-tool-card="read"] img')).toBeNull();
    step("Computer");
    click(kindRadio(host, "none"));
    step("Tools");
    expect(shell().querySelector("img")).toBeNull();
  });

  it("shows each kind the server lists, in its order; a kind not offered is greyed with the server's why and a link to the Computers settings", () => {
    const { host } = mount({ agent: agent(), caps: listed, step: "computer" });
    expect([...host.querySelectorAll('input[name="computer-kind"]')].map((x) => (x as HTMLInputElement).value)).toEqual(["none", "sandbox", "desktop", "phone", "browser"]);
    expect(kindRadio(host, "browser")!.disabled).toBe(true);
    expect(card(host, "browser")!.textContent).toContain("fixture: no provider of a browser computer can run here");
    expect(card(host, "browser")!.querySelector('a[href="#/settings/computers"]')).not.toBeNull();
    expect(kindRadio(host, "desktop")!.disabled).toBe(false);
  });

  it("keeps the compute provider's icon beside its name, including a disabled provider", () => {
    const { host, click } = mount({ agent: agent(), caps: listed, step: "computer" });
    click(kindRadio(host, "desktop"));
    for (const id of ["orgo", "e2b"]) {
      const label = providerRadio(host, id)!.closest("label")!;
      expect(label.querySelector(`[data-provider-icon="${id}"]`), id).not.toBeNull();
      expect(label.querySelector("img")?.getAttribute("alt")).toBe("");
    }
    expect(providerRadio(host, "e2b")!.disabled).toBe(true);
  });

  it("greys a kind offered with no provider ready, in its provider's words", () => {
    const { host } = mount({ agent: agent(), caps: listed, step: "computer" });
    expect(kindRadio(host, "phone")!.disabled).toBe(true);
    expect(card(host, "phone")!.textContent).toContain("fixture: Phone harness needs PHONE_HARNESS_API_KEY saved");
  });

  it("a kind picked shows its providers, one not ready disabled with its why, and the tools its loop gets as served", () => {
    const { host, click } = mount({ agent: agent(), caps: listed, step: "computer" });
    click(kindRadio(host, "desktop"));
    expect(providerRadio(host, "orgo")!.disabled).toBe(false);
    expect(providerRadio(host, "e2b")!.disabled).toBe(true);
    expect(providerRadio(host, "e2b")!.closest("label")!.textContent).toContain("fixture: E2B needs E2B_API_KEY saved");
    const tools = host.querySelector('[aria-label="Tools this computer adds"]')!;
    expect(tools.textContent).toBe("This computer adds these tools: read, write, edit, bash, screen.shot, input.actions");
    expect(tools.querySelector(".caps")).toBeNull();
    expect(host.textContent).not.toMatch(/the loop gets/i);
  });

  it("a kind picked takes its first ready provider, and the pick is saved as the computer", async () => {
    const { host, click, save, saved } = mount({ agent: agent(), caps: listed, step: "computer" });
    click(kindRadio(host, "desktop"));
    expect(providerRadio(host, "orgo")!.checked).toBe(true);
    await save();
    expect(saved()).toMatchObject({ computer: { kind: "desktop", provider: "orgo" } });
  });

  it("a metered provider says Metered, the word only; one that isn't says nothing of it", () => {
    const { host, click } = mount({ agent: agent(), caps: listed, step: "computer" });
    click(kindRadio(host, "desktop"));
    const orgo = providerRadio(host, "orgo")!.closest("label")!;
    expect(orgo.textContent).toContain("Metered");
    expect(orgo.querySelector("a")).toBeNull();
    click(kindRadio(host, "sandbox"));
    expect(providerRadio(host, "docker")!.closest("label")!.textContent).not.toContain("Metered");
  });

  it("under a metered provider, one line says its minutes aren't counted in a run's spending cap; not under one that isn't", () => {
    const LINE = "This provider bills by the minute through your own vendor account, and those minutes aren't counted in a run's spending cap.";
    const { host, click } = mount({ agent: agent(), caps: listed, step: "computer" });
    click(kindRadio(host, "desktop"));
    expect(providerRadio(host, "orgo")!.closest("label")!.textContent).toContain(LINE);
    expect(providerRadio(host, "e2b")!.closest("label")!.textContent).not.toContain(LINE);
    click(kindRadio(host, "sandbox"));
    expect(providerRadio(host, "docker")!.closest("label")!.textContent).not.toContain(LINE);
  });

  it("never says it under a metered browser provider: a browser's time is counted in a run's cap", () => {
    const LINE = "This provider bills by the minute through your own vendor account, and those minutes aren't counted in a run's spending cap.";
    const browsing = KINDS.map((k) => (k.kind === "browser" ? { kind: "browser", offered: true, groups: ["cdp"], tools: ["browser"], settings: ["image", "persistent", "record"], record: { available: true }, providers: [{ id: "browserbase", name: "Browserbase", secrets: [], required: [], ready: true, metered: true }] } : k));
    const { host, click } = mount({ agent: agent(), caps: { ...caps, computers: browsing }, step: "computer" });
    click(kindRadio(host, "browser"));
    const browserbase = providerRadio(host, "browserbase")!.closest("label")!;
    expect(browserbase.textContent).toContain("Metered");
    expect(browserbase.textContent).not.toContain(LINE);
    expect(browserbase.textContent).not.toContain("bills by the minute");
  });

  it("none is saved with no provider, and shows no provider list", async () => {
    const { host, click, save, saved } = mount({ agent: agent({ computer: { kind: "sandbox", provider: "docker" }, place: { mode: "sandbox", box: "docker" } }), caps: listed, step: "computer" });
    expect(kindRadio(host, "sandbox")!.checked).toBe(true);
    expect(providerRadio(host, "docker")!.checked).toBe(true);
    click(kindRadio(host, "none"));
    expect(host.querySelector('input[name="computer-provider"]')).toBeNull();
    await save();
    expect(saved()!.computer).toEqual({ kind: "none" });
  });

  // Which tools run only in a box is the capabilities' word (sandbox_only); the computers list comes from its own read.
  // Before the capabilities answer, or after their read failed, the editor has no tools listed: a pick that puts the
  // agent on the runner can't tell which of its tools to drop, so it changes nothing and says so.
  it("the capabilities not read: none picked for an agent in a box with bash is refused in words, and nothing puts it on the runner with bash", async () => {
    const { host, click, save, saved } = mount({ agent: agent({ computer: { kind: "sandbox", provider: "docker" }, place: { mode: "sandbox", box: "docker" }, tools: ["read", "bash"] }), caps: { ...listed, tools: [] }, step: "computer" });
    click(kindRadio(host, "none"));
    await save();
    const sent = saved() as { computer?: { kind: string }; tools?: string[] } | undefined;
    expect({ computer: sent?.computer?.kind, bash: sent?.tools?.includes("bash") }, "the Computer step saved the agent on the runner with bash, before the capabilities said which tools run only in a box").not.toEqual({ computer: "none", bash: true });
    expect(host.textContent).toContain("The server's tools haven't been read, so which of this agent's tools run only in a box is unknown: the computer was not changed. Try again, or reload the page if this stays.");
    expect(kindRadio(host, "sandbox")!.checked, "the computer picked after the refused pick").toBe(true);
  });
});
