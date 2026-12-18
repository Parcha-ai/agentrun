import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { AgentEditor } from "./AgentEditor";
import { toolOffers } from "@/lib/agentForm";
import { placesOf } from "@/lib/place";

// A new agent's place, as the server serves it (capabilities.places.default_place): the form starts on it, and in a
// sandbox it ticks bash with the other tools, so a new agent in the box has a shell. On the server (the runner), the form
// starts on the server: no place sent, bash not ticked. What the person picks or unticks is what is sent.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; });

const DOCKER = { mode: "sandbox", box: "docker" };
const boxes = [{ id: "modal", available: false, reason: "fixture: no modal" }, { id: "docker", available: true }];
const served = (extra: Record<string, unknown>) => placesOf({ places: { modes: ["runner", "sandbox"], boxes, ...extra } });
const tools = toolOffers([{ name: "read", available: true, harnesses: ["pi", "claude-agent", "codex", "opencode"] }, { name: "write", available: true, harnesses: ["pi", "claude-agent", "codex", "opencode"] }, { name: "bash", available: true, sandbox_only: true, harnesses: ["pi"] }, { name: "browser", available: true, harnesses: ["pi"] }]);
const capsWith = (places: ReturnType<typeof placesOf>, offers = tools) => ({ harnesses: [{ id: "pi", available: true }], thinking: ["low"], tools: offers, places });

function mount(places: ReturnType<typeof placesOf>, offers = tools) {
  let saved: Record<string, unknown> | undefined;
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(createElement(AgentEditor, { caps: capsWith(places, offers), step: "computer", onSave: async (f: Record<string, unknown>) => { saved = f; return null; } } as never)));
  const click = (el: Element | null | undefined) => act(() => { (el as HTMLElement).click(); });
  const input = (sel: string) => host.querySelector(sel) as HTMLInputElement | null;
  const step = (label: RegExp) => click([...host.querySelectorAll("button")].find((b) => label.test(b.textContent ?? "")));
  const fill = () => {
    step(/General|Instructions/);
    const set = (el: HTMLInputElement | HTMLTextAreaElement | null, value: string) => act(() => {
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
      el!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    set(host.querySelector("#agent-name"), "Shelly");
    set(host.querySelector("#agent-instructions"), "Probe.");
  };
  const save = async () => { await act(async () => { [...document.querySelectorAll("button")].find((b) => /^Create/.test(b.textContent ?? ""))!.click(); }); return saved; };
  return { host, click, input, step, fill, save };
}

describe("AgentEditor, a new agent's default place", () => {
  it("starts on the place the server serves as a new agent's default: the sandbox, its box picked", () => {
    const { input } = mount(served({ default_place: DOCKER }));
    expect(input('input[name="place"][value="sandbox"]')!.checked).toBe(true);
    expect(input('input[name="box"][value="docker"]')!.checked).toBe(true);
  });

  it("ticks bash with the other tools for a sandbox default, and not when the default is the server", () => {
    const boxed = mount(served({ default_place: DOCKER }));
    boxed.step(/Tools/);
    expect(boxed.input('input[type="checkbox"][value="bash"]')!.checked).toBe(true);
    expect(boxed.input('input[type="checkbox"][value="read"]')!.checked).toBe(true);
    // The browser runs beside the box (on the server, its files in the run's folder): a sandbox default ticks it too.
    expect(boxed.input('input[type="checkbox"][value="browser"]')!.checked).toBe(true);
    act(() => root?.unmount());
    document.body.innerHTML = "";
    // The runner as the default (Mode 2, whose runner has a shell): no default_reason, which comes only with null.
    const runner = mount(served({ default_place: { mode: "runner" } }));
    expect(runner.input('input[name="place"][value="runner"]')!.checked).toBe(true);
    runner.step(/Tools/);
    expect(runner.input('input[type="checkbox"][value="bash"]')!.checked).toBe(false);
    expect(runner.input('input[type="checkbox"][value="browser"]')!.checked).toBe(true);
  });

  it("never overrides the person: the default is sent as served, bash unticked stays off, and a pick of the server is sent", async () => {
    const kept = mount(served({ default_place: DOCKER }));
    kept.fill();
    expect(await kept.save()).toMatchObject({ place: DOCKER, tools: ["read", "write", "bash", "browser"] });
    act(() => root?.unmount());
    document.body.innerHTML = "";
    const unticked = mount(served({ default_place: DOCKER }));
    unticked.step(/Tools/);
    unticked.click(unticked.input('input[type="checkbox"][value="bash"]'));
    unticked.fill();
    expect(await unticked.save()).toMatchObject({ place: DOCKER, tools: ["read", "write", "browser"] });
    act(() => root?.unmount());
    document.body.innerHTML = "";
    const runner = mount(served({ default_place: DOCKER }));
    runner.click(runner.input('input[name="place"][value="runner"]'));
    runner.fill();
    expect(await runner.save()).toMatchObject({ place: { mode: "runner" }, tools: ["read", "write", "browser"] });
  });

  // No default place (default_place null: no Docker box, and a runner with no shell): the server refuses a create that
  // names no place and would get a box, so the form picks neither and Create waits for the person's choice.
  it("with no default place, starts on neither the server nor a box, ticks no shell tool, and creates only once a place is chosen", async () => {
    const none = served({ default_place: null, default_reason: "name a box: this server has no Docker box for a new agent." });
    expect(none?.defaultPlace).toBeNull();
    const form = mount(none);
    expect(form.input('input[name="place"][value="runner"]')!.checked).toBe(false);
    expect(form.input('input[name="place"][value="sandbox"]')!.checked).toBe(false);
    expect(form.host.querySelector("input[name=\"box\"]:checked")).toBeNull();
    expect(form.host.textContent).not.toContain("runs on the server");
    form.step(/Tools/);
    expect(form.input('input[type="checkbox"][value="bash"]')!.checked).toBe(false);
    form.fill();
    const create = () => [...document.querySelectorAll("button")].find((b) => /^Create/.test(b.textContent ?? "")) as HTMLButtonElement;
    expect(create().disabled).toBe(true);
    expect(form.host.textContent).toContain("Choose where it runs, in Computer: a box, or On the server.");
    form.step(/Computer/);
    form.click(form.input('input[name="place"][value="runner"]'));
    expect(create().disabled).toBe(false);
    expect(await form.save()).toMatchObject({ place: { mode: "runner" } });
  });
});

describe("AgentEditor, a tool on by default (capabilities' by_default: the browser)", () => {
  const byDefault = toolOffers([{ name: "read", available: true, harnesses: ["pi"] }, { name: "browser", available: true, by_default: true, harnesses: ["pi"] }]);
  const runnerDefault = () => served({ default_place: { mode: "runner" } });

  it("unticked, it is saved denied: its agent's runs would get it again otherwise", async () => {
    const off = mount(runnerDefault(), byDefault);
    off.step(/Tools/);
    off.click(off.input('input[type="checkbox"][value="browser"]'));
    off.fill();
    expect(await off.save()).toMatchObject({ tools: ["read"], tool_settings: { browser: { permission: "deny" } } });
  });

  it("left ticked, or ticked again, it is saved with no deny", async () => {
    const kept = mount(runnerDefault(), byDefault);
    kept.fill();
    const saved = await kept.save();
    expect(saved).toMatchObject({ tools: ["read", "browser"] });
    expect((saved as { tool_settings?: Record<string, unknown> }).tool_settings?.browser).toBeUndefined();
    act(() => root?.unmount());
    document.body.innerHTML = "";
    const back = mount(runnerDefault(), byDefault);
    back.step(/Tools/);
    back.click(back.input('input[type="checkbox"][value="browser"]'));
    back.click(back.input('input[type="checkbox"][value="browser"]'));
    back.fill();
    const again = await back.save();
    expect(again).toMatchObject({ tools: ["read", "browser"] });
    expect((again as { tool_settings?: Record<string, unknown> }).tool_settings?.browser).toBeUndefined();
  });
});
