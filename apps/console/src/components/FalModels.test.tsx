import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { ClientError } from "@/lib/clientError";
import type { FalModelsPage, FalModelsQuery, ToolSettings } from "@/lib/v2";
import { FalModels, falPricesOf, withFalPrices } from "./FalModels";

// The Tools step's fal models: the agent's own list (tool_settings.fal.models), each with the price of one job, and fal's
// catalog to pick from (GET /v2/settings/fal/models). A pick adds the id alone; the price is typed, never suggested.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; });

const FIRST: FalModelsPage = {
  models: [
    { id: "fal-ai/flux/schnell", name: "FLUX.1 [schnell]", category: "text-to-image", featured: true },
    { id: "fal-ai/veo3.1/fast", name: "Veo 3.1 Fast", category: "text-to-video", featured: true },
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
async function render(initial: ToolSettings, pages: (FalModelsPage | Error)[] = [FIRST]) {
  const asked: FalModelsQuery[] = [];
  const seen: ToolSettings[] = [];
  const search = async (query: FalModelsQuery) => { asked.push(query); const next = pages.shift() ?? { models: [] }; if (next instanceof Error) throw next; return next; };
  function Host() {
    const [settings, setSettings] = useState(initial);
    return createElement(FalModels, { settings, search, onChange: (next: ToolSettings) => { seen.push(next); setSettings(next); } });
  }
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(createElement(Host)));
  await flush();
  const listed = () => [...host.querySelectorAll('[aria-label="This agent\'s fal models"] li')].map((li) => li.querySelector("span")!.textContent);
  const row = (id: string) => host.querySelector(`[data-model="${id}"]`) as HTMLElement;
  const button = (label: string) => host.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement;
  return { host, asked, seen, listed, row, button, last: () => seen.at(-1)! };
}

describe("FalModels", () => {
  it("reads fal's catalog with no query, featured first, a retiring model marked", async () => {
    const page = await render({});
    expect(page.asked).toEqual([{}]);
    expect(page.row("fal-ai/flux/schnell").textContent).toContain("featured");
    expect(page.row("fal-ai/old-thing").textContent).toContain("retires 2026-12-31");
    expect(page.host.textContent).toContain("This agent lists no fal model, so every fal call is refused.");
  });

  it("adds a picked model with no price, and the price typed becomes a number; fal's other settings are kept", async () => {
    const page = await render({ fal: { permission: "ask" }, web_search: { provider: "firecrawl" } } as ToolSettings);
    await click(page.button("Add fal-ai/flux/schnell"));
    expect(page.last()).toEqual({ fal: { permission: "ask", models: { "fal-ai/flux/schnell": null } }, web_search: { provider: "firecrawl" } });
    expect(page.listed()).toEqual(["fal-ai/flux/schnell"]);
    expect(page.host.textContent).toContain("Type the price of one job: the save refuses a model with none.");
    expect(page.button("fal-ai/flux/schnell is listed").disabled).toBe(true);
    await type(page.host.querySelector('input[aria-label="Price of one fal-ai/flux/schnell job in USD"]') as HTMLInputElement, "0.003");
    expect(page.last()).toEqual({ fal: { permission: "ask", models: { "fal-ai/flux/schnell": 0.003 } }, web_search: { provider: "firecrawl" } });
    expect(page.host.textContent).not.toContain("Type the price of one job");
  });

  it("shows the agent's own prices, and removing the last model drops the models key alone", async () => {
    const page = await render({ fal: { permission: "allow", models: { "fal-ai/veo3.1/fast": 1.2 } } } as ToolSettings);
    expect(page.listed()).toEqual(["fal-ai/veo3.1/fast"]);
    expect((page.host.querySelector('input[aria-label="Price of one fal-ai/veo3.1/fast job in USD"]') as HTMLInputElement).value).toBe("1.2");
    await click(page.button("Remove fal-ai/veo3.1/fast"));
    expect(page.last()).toEqual({ fal: { permission: "allow" } });
    expect(withFalPrices({ fal: { models: { a: 1 } } } as ToolSettings, {})).toEqual({});
    expect(falPricesOf({})).toEqual({});
  });

  it("searches by text, pages by the answer's cursor, and says fal's refusal in its words", async () => {
    const busy = new ClientError(424, "upstream_failed", "fal's model catalog is busy (it limits listings without a key): try again in 55 s. Nothing was listed.");
    const page = await render({}, [FIRST, { models: [{ id: "fal-ai/more", name: "More", category: "text-to-image" }] }, busy]);
    await click([...page.host.querySelectorAll("button")].find((b) => b.textContent === "More models")!);
    await flush();
    expect(page.asked[1]).toEqual({ cursor: "Mg" });
    expect(page.row("fal-ai/more")).toBeTruthy();
    expect(page.row("fal-ai/flux/schnell")).toBeTruthy();
    await type(page.host.querySelector('input[aria-label="Search fal\'s models"]') as HTMLInputElement, "kling");
    await act(async () => { (page.host.querySelector("form[role=search]") as HTMLFormElement).requestSubmit(); });
    await flush();
    expect(page.asked[2]).toEqual({ q: "kling" });
    expect(page.host.querySelector('[role="alert"]')?.textContent).toBe("fal's model catalog is busy (it limits listings without a key): try again in 55 s. Nothing was listed.");
  });
});
