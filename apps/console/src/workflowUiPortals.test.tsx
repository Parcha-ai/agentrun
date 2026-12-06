import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { Dialog } from "@/workflow-ui/ui/dialog";
import { Picker } from "@/workflow-ui/ui/picker";

// A host renders the views inside an element with the class `agentrun-wf`, and @parcha/agentrun-workflow-ui/styles.css
// styles only what is under it. A picker's open list and a dialog float above the page through Headless UI's portals,
// at the end of the body and outside that element, so each one carries the class itself.

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
});

/** `element` rendered inside a host's `.agentrun-wf` element. */
function renderInHost(element: Parameters<Root["render"]>[0]) {
  const host = document.body.appendChild(document.createElement("div"));
  host.className = "agentrun-wf";
  root = createRoot(host);
  act(() => root!.render(element));
  return host;
}

const settle = async () => { for (let i = 0; i < 4; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };

describe("the views' floating parts, under the stylesheet's root class", () => {
  it("a picker's open list", async () => {
    const host = renderInHost(createElement(Picker, { label: "provider", value: "jev", onChange: () => {}, options: [{ value: "jev", label: "jev" }, { value: "parallel", label: "parallel" }] }));
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')!.click(); });
    await settle();
    const list = document.querySelector('[role="listbox"]');
    expect(list).not.toBeNull();
    expect(host.contains(list)).toBe(false);
    expect(list!.closest(".agentrun-wf")).not.toBeNull();
    expect(list!.querySelectorAll('[role="option"]')).toHaveLength(2);
  });

  it("a dialog", async () => {
    const host = renderInHost(createElement(Dialog, { open: true, onClose: () => {}, title: "Page image", children: "the page" }));
    await settle();
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(host.contains(dialog)).toBe(false);
    const panel = [...document.querySelectorAll("div")].find((node) => node.className.includes("border-border-strong"));
    expect(panel?.closest(".agentrun-wf .relative")).not.toBeNull();
  });
});
