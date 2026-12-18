import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { ClientError } from "@/lib/clientError";
import type { FalModelsPage, FalModelsQuery, ToolSettings } from "@/lib/v2";
import { FalModels, falIdsOf, falPricedBefore, withFalIds } from "./FalModels";

// The Tools step's fal models: the agent's own list (tool_settings.fal.models, ids alone) and the priced models to pick
// from (GET /v2/settings/fal/models). A pick adds an id; a price is the server's, shown read-only, never typed.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// The category picker's positioning watches its field's size; jsdom has no ResizeObserver.
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;

let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; });

const PRICING_GATEWAY = "each job is held at fal's list price for its input, read through the model gateway: a model with no price shown is priced when it runs";
const GATEWAY: FalModelsPage = {
  route: "gateway", pricing: PRICING_GATEWAY,
  models: [
    { id: "fal-ai/flux/schnell", name: "FLUX.1 [schnell]", category: "text-to-image", featured: true, priced_by: "count", price_usd: 0.003 },
    { id: "fal-ai/new-image", name: "New Image", category: "text-to-image", priced_by: "count" },
    { id: "fal-ai/recraft/v3/text-to-image", price_usd: 0.04 },
  ],
  next_cursor: "Mg",
};
const DIRECT: FalModelsPage = {
  route: "direct", pricing: "each job is priced at fal's list price for its input",
  models: [
    { id: "fal-ai/flux/schnell", name: "FLUX.1 [schnell]", category: "text-to-image", featured: true },
    { id: "fal-ai/old-thing", name: "Old Thing", category: "image-to-video", retires_at: "2026-12-31T08:00:00.000Z", replacement: "fal-ai/new-thing" },
  ],
  next_cursor: "Mg",
};

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const type = async (input: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});
const click = async (el: Element) => act(async () => { (el as HTMLElement).click(); });

/** The section with its settings kept as an editor keeps them; `pages` answers each search in turn. */
async function render(initial: ToolSettings, pages: (FalModelsPage | Error | ((signal?: AbortSignal) => Promise<FalModelsPage>))[] = [GATEWAY]) {
  const asked: FalModelsQuery[] = [];
  const seen: ToolSettings[] = [];
  const search = async (query: FalModelsQuery, signal?: AbortSignal) => {
    asked.push(query);
    const next = pages.shift() ?? { route: "none" as const, models: [] };
    if (typeof next === "function") return next(signal);
    if (next instanceof Error) throw next;
    return next;
  };
  function Host() {
    const [settings, setSettings] = useState(initial);
    return createElement(FalModels, { settings, search, onChange: (next: ToolSettings) => { seen.push(next); setSettings(next); } });
  }
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(createElement(Host)));
  await flush();
  const listed = (id: string) => host.querySelector(`[data-listed="${id}"]`) as HTMLElement | null;
  const row = (id: string) => host.querySelector(`[data-model="${id}"]`) as HTMLElement | null;
  const button = (label: string) => host.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement;
  const byText = (text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === text);
  return { host, asked, seen, listed, row, button, byText, last: () => seen.at(-1)! };
}

describe("FalModels", () => {
  it("can finish an earlier page after reaching the end without reopening forward pagination", async () => {
    const page = await render({}, [
      { ...DIRECT, models: [], note: "First page incomplete" },
      { route: "direct", models: [] },
      { ...DIRECT, models: [{ id: "recovered" }] },
    ]);
    await click(page.byText("More models")!);
    expect(page.host.textContent).toContain("First page incomplete");
    expect(page.host.textContent).not.toContain("no priced image");
    await click(page.byText("Check page 1 again")!);
    expect(page.asked).toEqual([{}, { cursor: "Mg" }, {}]);
    expect(page.row("recovered")).toBeTruthy();
    expect(page.byText("More models")).toBeUndefined();
    expect(page.host.textContent).not.toContain("First page incomplete");
  });

  it("retries incomplete pages independently while keeping the latest forward cursor", async () => {
    const page = await render({}, [
      { ...DIRECT, note: "First incomplete" },
      { route: "direct", models: [], note: "Second incomplete", next_cursor: "Mw" },
      { route: "direct", models: [], next_cursor: "NA" },
      new Error("Try again"),
      { route: "direct", models: [{ id: "from-second" }], next_cursor: "Mw" },
      DIRECT,
      { route: "direct", models: [{ id: "last" }] },
    ]);
    await click(page.byText("More models")!);
    await click(page.byText("More models")!);
    await click(page.byText("Check page 2 again")!);
    expect(page.host.querySelector('[role="alert"]')?.textContent).toContain("Try again");
    await click(page.byText("Check page 2 again")!);
    expect(page.host.textContent).not.toContain("Second incomplete");
    expect(page.row("from-second")).toBeTruthy();
    await click(page.byText("Check page 1 again")!);
    expect(page.host.querySelectorAll('[data-model="fal-ai/flux/schnell"]')).toHaveLength(1);
    await click(page.byText("More models")!);
    expect(page.asked).toEqual([{}, { cursor: "Mg" }, { cursor: "Mw" }, { cursor: "Mg" }, { cursor: "Mg" }, {}, { cursor: "NA" }]);
    expect(page.row("last")).toBeTruthy();
  });

  it("can check an incomplete first page again even without a next cursor", async () => {
    const page = await render({}, [
      { route: "direct", models: [], note: "Some video models still need checking." },
      { route: "direct", models: [{ id: "new-video" }] },
    ]);
    expect(page.host.textContent).not.toContain("no priced image");
    expect(page.byText("More models")).toBeUndefined();
    await click(page.byText("Check this page again")!);
    expect(page.asked).toEqual([{}, {}]);
    expect(page.row("new-video")).toBeTruthy();
    expect(page.byText("Check this page again")).toBeUndefined();
  });

  it("rechecks the current cursor, keeps earlier results once and still advances with More models", async () => {
    const page = await render({}, [
      DIRECT,
      { route: "direct", models: [{ id: "first-video" }], note: "Partial page", next_cursor: "Mw" },
      { route: "direct", models: [{ id: "first-video" }, { id: "second-video" }], next_cursor: "Mw" },
      { route: "direct", models: [{ id: "last-video" }] },
    ]);
    await click(page.byText("More models")!);
    await click(page.byText("Check this page again")!);
    expect(page.host.querySelectorAll('[data-model="first-video"]')).toHaveLength(1);
    expect(page.row("fal-ai/flux/schnell")).toBeTruthy();
    expect(page.row("second-video")).toBeTruthy();
    await click(page.byText("More models")!);
    expect(page.asked).toEqual([{}, { cursor: "Mg" }, { cursor: "Mg" }, { cursor: "Mw" }]);
    expect(page.row("last-video")).toBeTruthy();
  });

  it("takes no price anywhere: the section has no input but its search", async () => {
    const page = await render({ fal: { models: ["fal-ai/flux/schnell"] } } as ToolSettings);
    const inputs = [...page.host.querySelectorAll("input")];
    expect(inputs.map((i) => i.getAttribute("aria-label"))).toEqual(["Search fal models"]);
  });

  it("on the gateway, lists fal's priced catalog with the operator's price where it sets one, read-only, and adds a pick as an id; fal's other settings are kept", async () => {
    const page = await render({ fal: { permission: "ask" }, web_search: { provider: "firecrawl" } } as ToolSettings);
    expect(page.asked).toEqual([{}]);
    expect(page.row("fal-ai/flux/schnell")!.textContent).toContain("$0.0030 a job");
    expect(page.row("fal-ai/flux/schnell")!.textContent).toContain("featured");
    expect(page.row("fal-ai/new-image")!.textContent).toContain("priced when it runs");
    expect(page.row("fal-ai/new-image")!.textContent).not.toMatch(/\$[\d.]+ a job/);
    expect(page.host.textContent).toContain("priced when it runs");
    expect(page.host.querySelector('[aria-label="Category"]')).not.toBeNull();
    expect(page.byText("More models")).toBeTruthy();
    await click(page.button("Add fal-ai/flux/schnell"));
    expect(page.last()).toEqual({ fal: { permission: "ask", models: ["fal-ai/flux/schnell"] }, web_search: { provider: "firecrawl" } });
    expect(page.listed("fal-ai/flux/schnell")!.textContent).toContain("$0.0030 a job");
    expect(page.button("fal-ai/flux/schnell is listed").disabled).toBe(true);
  });

  it("says which models a job can be made on: on the gateway any priceable one unless only_listed, on the server's own key the listed alone", async () => {
    const reach = (page: { host: HTMLElement }) => page.host.querySelector("[data-fal-reach]")!.textContent!;
    const open = await render({ fal: { models: ["fal-ai/flux/schnell"] } } as ToolSettings);
    expect(reach(open)).toContain("still made when fal's catalog has it");
    expect(reach(open)).not.toContain("A model not listed is refused unsent.");
    act(() => root!.unmount());
    const held = await render({ fal: { models: ["fal-ai/flux/schnell"], only_listed: true } } as unknown as ToolSettings);
    expect(reach(held)).toContain("A model not listed is refused unsent.");
    expect(reach(held)).not.toContain("still made");
    act(() => root!.unmount());
    const direct = await render({ fal: { models: ["fal-ai/flux/schnell"] } } as ToolSettings, [{ route: "direct", models: [] }]);
    expect(reach(direct)).toContain("A model not listed is refused unsent.");
    act(() => root!.unmount());
    const none = await render({ fal: { models: ["fal-ai/flux/schnell"] } } as ToolSettings, [{ route: "none", models: [] }]);
    expect(reach(none)).toContain("makes no job here");
    expect(reach(none)).not.toContain("still made");
  });

  it("with no models listed, says every call is refused only where the listed models bind; on the gateway, that a job is still made", async () => {
    const empty = (page: { host: HTMLElement }) => page.host.querySelector("[data-fal-empty]")!.textContent!;
    const open = await render({ fal: { permission: "ask" } } as ToolSettings);
    expect(empty(open)).toContain("still makes a job on any model fal's catalog has");
    expect(empty(open)).not.toContain("every fal call is refused");
    act(() => root!.unmount());
    const held = await render({ fal: { only_listed: true } } as unknown as ToolSettings);
    expect(empty(held)).toContain("every fal call is refused");
    act(() => root!.unmount());
    const direct = await render({ fal: { permission: "ask" } } as ToolSettings, [{ route: "direct", models: [] }]);
    expect(empty(direct)).toContain("every fal call is refused");
  });

  it("on the gateway, a listed model the operator does not price is priced when it runs, never marked refused", async () => {
    const page = await render({ fal: { models: ["fal-ai/flux/schnell", "fal-ai/unpriced"] } } as ToolSettings);
    expect(page.listed("fal-ai/unpriced")!.textContent).toContain("priced when it runs");
    expect(page.listed("fal-ai/unpriced")!.textContent).not.toContain("refused");
    expect(page.listed("fal-ai/flux/schnell")!.textContent).toContain("$0.0030 a job");
  });

  it("reads the shape before as its ids, uses none of its prices, and writes the ids alone when asked", async () => {
    const before = { fal: { permission: "allow", models: { "fal-ai/flux/schnell": 0, "fal-ai/recraft/v3/text-to-image": 9 } } } as unknown as ToolSettings;
    expect(falIdsOf(before)).toEqual(["fal-ai/flux/schnell", "fal-ai/recraft/v3/text-to-image"]);
    expect(falPricedBefore(before)).toBe(true);
    const page = await render(before);
    expect(page.host.textContent).toContain("Those prices are not used");
    expect(page.listed("fal-ai/flux/schnell")!.textContent).toContain("$0.0030 a job");
    expect(page.listed("fal-ai/recraft/v3/text-to-image")!.textContent).toContain("$0.04 a job");
    expect(page.host.textContent).not.toContain("$9");
    await click(page.byText("Keep the ids alone")!);
    expect(page.last()).toEqual({ fal: { permission: "allow", models: ["fal-ai/flux/schnell", "fal-ai/recraft/v3/text-to-image"] } });
    expect(page.host.textContent).not.toContain("Those prices are not used");
  });

  it("removing the last model drops the models key alone", async () => {
    const page = await render({ fal: { permission: "allow", models: ["fal-ai/flux/schnell"] } } as ToolSettings);
    await click(page.button("Remove fal-ai/flux/schnell"));
    expect(page.last()).toEqual({ fal: { permission: "allow" } });
    expect(withFalIds({ fal: { models: ["a"] } } as ToolSettings, [])).toEqual({});
    expect(falIdsOf({})).toEqual([]);
  });

  it("says the server's note when nothing can be offered", async () => {
    const note = "fal: no operator prices (AGENT_FAL_PRICES is not set); every fal job on the model gateway is refused unsent until AGENT_FAL_PRICES names each model's price";
    const page = await render({}, [{ route: "gateway", pricing: PRICING_GATEWAY, models: [], note }]);
    expect(page.host.textContent).toContain(note);
    expect(page.host.querySelector('[data-model]')).toBeNull();
  });

  it("on a server's own fal key, fal's priced catalog: featured, a category, a retiring model, fal's list price, more pages", async () => {
    const busy = new ClientError(424, "upstream_failed", "fal's model catalog is busy (it limits listings without a key): try again in 55 s. Nothing was listed.");
    const page = await render({ fal: { models: ["fal-ai/flux/schnell"] } } as ToolSettings, [DIRECT, { route: "direct", pricing: DIRECT.pricing, models: [{ id: "fal-ai/more", name: "More", category: "text-to-image" }] }, busy]);
    expect(page.row("fal-ai/flux/schnell")!.textContent).toContain("featured");
    expect(page.row("fal-ai/old-thing")!.textContent).toContain("retires 2026-12-31");
    expect(page.listed("fal-ai/flux/schnell")!.textContent).toContain("fal's list price");
    expect(page.host.textContent).not.toMatch(/\$[\d.]+ a job/);
    await click(page.byText("More models")!);
    await flush();
    expect(page.asked[1]).toEqual({ cursor: "Mg" });
    expect(page.row("fal-ai/more")).toBeTruthy();
    await type(page.host.querySelector('input[aria-label="Search fal models"]') as HTMLInputElement, "kling");
    await act(async () => { (page.host.querySelector("form[role=search]") as HTMLFormElement).requestSubmit(); });
    await flush();
    expect(page.asked[2]).toEqual({ q: "kling" });
    expect(page.host.querySelector('[role="alert"]')?.textContent).toBe("fal's model catalog is busy (it limits listings without a key): try again in 55 s. Nothing was listed.");
  });

  it("a failed category request still shows the category picker, which goes back to every category", async () => {
    const busy = new ClientError(424, "upstream_failed", "fal's model catalog is busy (it limits listings without a key): try again in 55 s. Nothing was listed.");
    const page = await render({}, [DIRECT, busy, DIRECT]);
    const pick = async (value: string) => {
      await click(page.host.querySelector('button[aria-label="Category"]')!);
      await act(async () => document.querySelector<HTMLElement>(`[role="option"][data-value="${value}"]`)!.click());
      await flush();
    };
    await pick("text-to-video");
    expect(page.asked[1]).toEqual({ category: "text-to-video" });
    expect(page.host.querySelector('[role="alert"]')?.textContent).toContain("busy");
    expect(page.host.querySelector('button[aria-label="Category"]')).toBeTruthy();
    await pick("__every__");
    expect(page.asked[2]).toEqual({});
    expect(page.host.querySelector('[role="alert"]')).toBeNull();
    expect(page.row("fal-ai/flux/schnell")).toBeTruthy();
  });

  it("on the gateway, a category keeps the operator's price of a listed model its page does not name", async () => {
    const VIDEO: FalModelsPage = { ...GATEWAY, models: [{ id: "fal-ai/kling-video/v3/pro/text-to-video", category: "text-to-video", priced_by: "length" }] };
    const page = await render({ fal: { models: ["fal-ai/flux/schnell"] } } as ToolSettings, [GATEWAY, VIDEO]);
    expect(page.listed("fal-ai/flux/schnell")!.textContent).toContain("$0.0030 a job");
    await click(page.host.querySelector('button[aria-label="Category"]')!);
    await act(async () => document.querySelector<HTMLElement>('[role="option"][data-value="text-to-video"]')!.click());
    await flush();
    expect(page.asked[1]).toEqual({ category: "text-to-video" });
    expect(page.listed("fal-ai/flux/schnell")!.textContent).toContain("$0.0030 a job");
    expect(page.listed("fal-ai/flux/schnell")!.textContent).not.toContain("priced when it runs");
  });

  it("a page still being read when the search changes never lands on the new one", async () => {
    let release: (page: FalModelsPage) => void = () => {};
    const slow = (signal?: AbortSignal) => new Promise<FalModelsPage>((resolve, reject) => { release = resolve; signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))); });
    const page = await render({}, [DIRECT, slow, { route: "direct", pricing: DIRECT.pricing, models: [{ id: "fal-ai/kling", name: "Kling", category: "text-to-video" }] }]);
    await click(page.byText("More models")!);
    await type(page.host.querySelector('input[aria-label="Search fal models"]') as HTMLInputElement, "kling");
    await act(async () => { (page.host.querySelector("form[role=search]") as HTMLFormElement).requestSubmit(); });
    await flush();
    await act(async () => { release({ route: "direct", pricing: DIRECT.pricing, models: [{ id: "fal-ai/stale", name: "Stale", category: "text-to-image" }], next_cursor: "OLD" }); });
    await flush();
    expect(page.row("fal-ai/kling")).toBeTruthy();
    expect(page.row("fal-ai/stale")).toBeNull();
    expect(page.byText("More models")).toBeUndefined();
  });
});
