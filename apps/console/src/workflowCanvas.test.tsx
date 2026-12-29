import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { addBranch, duplicate, insert, move, placeholderNode, remove, removeBranch, rename, unwrap, wrap } from "@dsl/edit";
import { exampleInput } from "@/lib/runStart";
import { WORKFLOW_STARTER } from "@/lib/workflowStarter";
import { optionsOf, pick, picker, valueOf, wordsOf } from "@/test/picker";
import { WorkflowEditor } from "@/workflow-ui/components/WorkflowEditor";
import { lintWorkflow } from "@/workflow-ui/lib/workflowDoc";
import type { WorkflowCheck } from "@/workflow-ui/client";

// Editing the workflow on its graph: every action on the canvas is one of the DSL's pure edits, and the text the editor
// hands back is that edit's document, written as JSON.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot> | undefined;
let box: HTMLDivElement;
afterEach(() => { act(() => root?.unmount()); vi.useRealTimers(); document.body.innerHTML = ""; });

type Props = Partial<Parameters<typeof WorkflowEditor>[0]>;
const code = (label: string) => ({ node: "code", label, code: "(s) => s" });
const flow = (root: unknown) => ({ v: 2, name: "t", root });
const chain = (...labels: string[]) => flow({ node: "chain", steps: labels.map(code) });
const json = (doc: unknown) => JSON.stringify(doc, null, 2);

/** The editor inside a host that keeps its text, as the console's agent page does. `texts`: each text handed back. */
async function mount(initial: string, props: Props = {}) {
  const texts: string[] = [];
  const state = { text: initial, set: (_t: string) => {} };
  function Host() {
    const [text, setText] = useState(initial);
    state.text = text;
    state.set = setText;
    return createElement(WorkflowEditor, { text, onText: (t: string) => { texts.push(t); setText(t); }, ...props });
  }
  box = document.createElement("div");
  document.body.appendChild(box);
  root = createRoot(box);
  await act(async () => { root!.render(createElement(Host)); });
  /** The text as the host sets it: typed into the editor, or read again. */
  const retype = async (t: string) => { await act(async () => { state.set(t); }); };
  return { texts, text: () => state.text, retype };
}

const named = (name: string) => document.body.querySelector<HTMLElement>(`[aria-label="${name}"]`);
const buttonWith = (words: string) => [...document.body.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === words) ?? null;
/** The popover hint the menu shows beside `item` while the pointer is over it. */
const hintOf = async (item: HTMLElement) => {
  await act(async () => { item.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
  return document.body.querySelector("[data-menu-hint]")?.textContent ?? null;
};
const press = async (el: HTMLElement | null, what = "") => {
  expect(el, what).toBeTruthy();
  await act(async () => { el!.click(); });
};
const select = (label: string) => press(document.body.querySelector<HTMLElement>(`[data-node-label="${label}"]`), `the node ${label}`);

const menu = async (label: string, item: string) => {
  await select(label);
  await press(named(`Actions for ${label}`), `the actions of ${label}`);
  await press(buttonWith(item), item);
};
const selectedPath = () => document.body.querySelector("[data-node-path][aria-pressed=true]")?.getAttribute("data-node-path") ?? null;
const keyOn = async (el: Element, init: KeyboardEventInit) => { await act(async () => { el.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })); }); };
const canvas = () => document.body.querySelector<HTMLElement>("[data-canvas]")!;
const fire = async (el: Element, type: string) => { await act(async () => { el.dispatchEvent(new Event(type, { bubbles: true, cancelable: true })); }); };
/** Opens a node's properties as a person does: a click selects it, a double-click opens its dialog. */
const edit = async (label: string) => {
  await select(label);
  await act(async () => { document.body.querySelector(`[data-node-label="${label}"]`)!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true })); });
};
/** Closes the open dialog with its Close button. The dialog traps the keyboard, so a person reaches the canvas's undo
 *  only after this: gives back what then has the focus, for the keys to go to. */
const closeDialog = async () => {
  await press(named("Close"), "the dialog's Close");
  expect(document.body.querySelector("[role=dialog]"), "the dialog is gone").toBeNull();
  return document.activeElement!;
};
/** Closes the dialog and goes back to the canvas, as a person does before using its undo keys: gives back the canvas. */
const backToCanvas = async () => {
  await closeDialog();
  await act(async () => canvas().focus());
  expect(document.activeElement).toBe(canvas());
  return canvas();
};
/** Opens the selected node's properties from its menu, as the keyboard does. */
const editSelected = async () => {
  const name = document.body.querySelector("[data-node-path][aria-pressed=true]")?.getAttribute("data-node-label");
  await press(named(`Actions for ${name}`), `the actions of ${name}`);
  await press(buttonWith("Edit properties"), "Edit properties");
};
/** Opens the workflow's input and output from the graph's header. */
const openIo = () => press(buttonWith("Input and output"), "Input and output");
/** Types into a text control as a person does, so React hears it; `leave` moves the focus off it. */
const typeInto = async (control: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  const proto = control instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(control, value);
  await act(async () => { control.dispatchEvent(new Event("input", { bubbles: true })); });
};
const leave = async (control: Element) => { await act(async () => { control.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); }); };

describe("the canvas: where a panel opens", () => {
  const rect = (top: number, height: number, left = 0, width = 200) =>
    ({ top, bottom: top + height, left, right: left + width, height, width, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
  it("opens the palette under its insert point when there is no room above it in the view", async () => {
    await mount(json(chain("a")));
    await press(named("Insert after a"));
    const palette = named("Node kinds")!;
    expect(palette.style.top).not.toBe("");
    expect(palette.style.bottom).toBe("");
  });
  it("opens it over the point when the room is above and not below", async () => {
    // The drawing sits low in the view, and the palette is taller than what is left under it.
    const spy = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      if (this.matches("[role=dialog]")) return rect(0, 300);
      if (this.matches("[data-canvas-layer]")) return rect(window.innerHeight - 150, 140);
      return rect(0, 0);
    });
    try {
      await mount(json(chain("a")));
      await press(named("Insert after a"));
      const palette = named("Node kinds")!;
      expect(palette.style.bottom).not.toBe("");
      expect(palette.style.top).toBe("");
    } finally { spy.mockRestore(); }
  });
  it("with room for it neither above nor below, opens it downward, raised to end in the view", async () => {
    const layerTop = 100, height = window.innerHeight - 60;
    const spy = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      if (this.matches("[role=dialog]")) return rect(0, height);
      if (this.matches("[data-canvas-layer]")) return rect(layerTop, 140);
      return rect(0, 0);
    });
    try {
      await mount(json(chain("a")));
      await press(named("Insert after a"));
      const palette = named("Node kinds")!;
      expect(palette.style.bottom).toBe("");
      const top = layerTop + parseFloat(palette.style.top);
      expect(top).toBeGreaterThanOrEqual(0);
      expect(top + height).toBeLessThanOrEqual(window.innerHeight);
    } finally { spy.mockRestore(); }
  });
  it("moves a node's menu left to end inside the view's right edge, as on a phone with the node near that edge", async () => {
    // The drawing starts 60px from the window's right edge: the menu, 288px wide, would open past it.
    const layerLeft = window.innerWidth - 60, width = 288;
    const spy = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      if (this.matches("[role=menu]")) return rect(0, 200, 0, width);
      if (this.matches("[data-canvas-layer]")) return rect(0, 400, layerLeft, 60);
      return rect(0, 0);
    });
    try {
      await mount(json(chain("a")));
      await select("a");
      await press(named("Actions for a"));
      const menu = document.body.querySelector<HTMLElement>("[role=menu]")!;
      const left = layerLeft + parseFloat(menu.style.left);
      expect(left + width).toBeLessThanOrEqual(window.innerWidth);
      expect(left).toBeGreaterThanOrEqual(0);
    } finally { spy.mockRestore(); }
  });
  it("leaves a menu that fits where it opens, beside its node", async () => {
    await mount(json(chain("a")));
    await select("a");
    const actions = named("Actions for a")!;
    await press(actions);
    expect(document.body.querySelector<HTMLElement>("[role=menu]")!.style.left).toBe(actions.style.left);
  });
});

describe("the canvas on a touch screen", () => {
  /** A pointer lifting, as a touch screen or a mouse sends it (jsdom has no PointerEvent: a MouseEvent carries its type). */
  const pointerUp = (pointerType: string, x = 10, y = 10) => Object.assign(new MouseEvent("pointerup", { bubbles: true, clientX: x, clientY: y }), { pointerType });
  /** A tap as a touch screen sends it: the pointer lifts, then the click. */
  const tap = async (label: string, x = 10, y = 10) => {
    const el = document.body.querySelector<HTMLElement>(`[data-node-label="${label}"]`)!;
    await act(async () => {
      el.dispatchEvent(pointerUp("touch", x, y));
      el.click();
    });
  };
  const properties = () => document.body.querySelectorAll("[aria-label='Node properties']").length;
  it("opens a node's properties on a double tap, as a double-click does, and once when the browser sends a dblclick too", async () => {
    await mount(json(chain("a", "b")));
    await tap("a");
    expect(selectedPath()).toBe("/root/steps/0");
    expect(properties()).toBe(0);
    await tap("a", 14, 12);
    expect(properties()).toBe(1);
    expect(document.body.querySelector("[data-node-form='/root/steps/0']")).toBeTruthy();
    await act(async () => { document.body.querySelector("[data-node-label='a']")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
    expect(properties()).toBe(1);
  });
  it("takes taps on two nodes, taps far apart, and a mouse's clicks as selections", async () => {
    const now = vi.spyOn(performance, "now");
    try {
      await mount(json(chain("a", "b")));
      now.mockReturnValue(1000);
      await tap("a");
      await tap("b");
      expect(selectedPath()).toBe("/root/steps/1");
      expect(properties()).toBe(0);
      now.mockReturnValue(2000);
      await tap("b");
      expect(properties()).toBe(0);
      await tap("b", 80, 80);
      expect(properties()).toBe(0);
      const el = document.body.querySelector<HTMLElement>("[data-node-label='a']")!;
      for (let k = 0; k < 2; k++) await act(async () => { el.dispatchEvent(pointerUp("mouse")); el.click(); });
      expect(selectedPath()).toBe("/root/steps/0");
      expect(properties()).toBe(0);
    } finally { now.mockRestore(); }
  });
});

describe("the canvas: its controls on the drawing", () => {
  it("keeps the drawing at the size the graph gives it after a redraw, so each control stays on its node", async () => {
    await mount(json(chain("a", "b")));
    const graph = () => document.body.querySelector<SVGSVGElement>("[data-canvas] svg")!;
    expect(parseFloat(graph().style.minWidth || "0")).toBe(0);
    await select("b"); // a new selection redraws the graph
    expect(parseFloat(graph().style.minWidth || "0")).toBe(0);
  });
});

describe("the canvas: the node an insert or a copy adds is the one selected", () => {
  // Beside a node alone in its slot, the DSL makes a chain of the two; the chain is new too, and the form is not its.
  it("selects the node inserted beside a lone root, not the chain made around the two", async () => {
    const doc = flow(code("a"));
    const { texts } = await mount(json(doc));
    await press(named("Insert after a"));
    await press(buttonWith("agent"));
    expect(texts).toEqual([json(insert(doc, "", "root", 1, placeholderNode(doc, "agent")).doc)]);
    expect(selectedPath()).toBe("/root/steps/1");
    await editSelected();
    expect(document.body.querySelector("[data-node-form='/root/steps/1']")).toBeTruthy();
  });
  it("selects the copy of a node alone in a route's branch, not the chain made around the two", async () => {
    const doc = flow({ node: "route", label: "r", valuePath: "x", branches: { yes: { body: code("a") }, no: { body: code("b") } } });
    const { texts } = await mount(json(doc));
    await menu("a", "Duplicate");
    expect(texts).toEqual([json(duplicate(doc, "/root/branches/yes/body").doc)]);
    expect(selectedPath()).toBe("/root/branches/yes/body/steps/1");
    await editSelected();
    expect(document.body.querySelector("[data-node-form='/root/branches/yes/body/steps/1']")).toBeTruthy();
  });
});

describe("the canvas: what an edit leaves for the person to check", () => {
  // The copy's agent takes a fresh label, and so a fresh key; its code still reads the original's, and no edit rewrites code.
  const mapped = flow({ node: "chain", steps: [
    { node: "map", label: "each", itemsPath: "xs", as: "outs", body: { node: "chain", steps: [
      { node: "agent", label: "draft", instructions: "Write it.", out: "o" },
      { node: "code", label: "use", code: "(s) => ({ n: s.draft.length })", as: "used" },
    ] } },
  ] });
  it("names the copy's code that still names a key the copy renamed, and selects it on a click", async () => {
    const { texts } = await mount(json(mapped));
    await menu("each", "Duplicate");
    const copied = duplicate(mapped, "/root/steps/0");
    expect(copied.mentions).toEqual(["/root/steps/1/body/steps/1"]);
    expect(texts).toEqual([json(copied.doc)]);
    const notice = document.body.querySelector<HTMLElement>("[data-unrewritten]");
    expect(notice?.textContent).toContain("use_2");
    await press(notice!.querySelector<HTMLElement>("[data-mention='/root/steps/1/body/steps/1']"), "the mention");
    expect(selectedPath()).toBe("/root/steps/1/body/steps/1");
    await keyOn(canvas(), { key: "z", ctrlKey: true });
    expect(document.body.querySelector("[data-unrewritten]")).toBeNull();
  });
});

describe("the canvas: a branch's name in a path", () => {
  it("gives the keyboard back to an insert point in a branch whose name holds a quote", async () => {
    const doc = flow({ node: "route", label: "r", valuePath: "x", branches: { 'a"b': { body: code("x") }, no: { body: code("y") } } });
    await mount(json(doc));
    const point = named("Insert before x")!;
    await press(point);
    await keyOn(named("Node kinds")!, { key: "Escape" });
    expect(named("Node kinds")).toBeNull();
    expect(document.activeElement).toBe(named("Insert before x"));
  });
});

describe("the canvas: inserting from the palette", () => {
  it("writes exactly insert's document, a node of the picked kind with its required fields, and selects it", async () => {
    const doc = chain("a", "b");
    const onSelectNode = vi.fn();
    const { texts } = await mount(json(doc), { onSelectNode });
    await press(named("Insert after b"));
    expect(document.body.querySelector("[aria-label='Node kinds']")).toBeTruthy();
    await press(buttonWith("agent"));
    expect(texts).toEqual([json(insert(doc, "/root", "steps", 2, placeholderNode(doc, "agent")).doc)]);
    expect(selectedPath()).toBe("/root/steps/2");
    expect(onSelectNode).toHaveBeenLastCalledWith("/root/steps/2");
  });
  it.each(["judge", "sift"])("gives a %s its first question, as Add a question does, in the same edit: one undo takes both away", async (kind) => {
    const doc = chain("a");
    const { texts, text } = await mount(json(doc));
    await press(named("Insert after a"));
    await press(buttonWith(kind));
    expect(texts).toHaveLength(1);
    const written = JSON.parse(text());
    const id = `${kind[0]!.toUpperCase()}${kind.slice(1)}`;
    expect(written.root.steps[1]).toMatchObject({ node: kind, label: kind, out: id });
    expect(written.root.steps[1].keep).toEqual(kind === "sift" ? { path: "question", gte: 0.5 } : undefined);
    expect(written.schemas).toEqual({ [id]: { type: "object", additionalProperties: false, required: ["question"], properties: { question: { type: "boolean" } } } });
    // The console's own check finds nothing on the fresh node, its out among it: the out names a schema that is there.
    expect(lintWorkflow(written).filter((issue) => issue.path.startsWith("/root/steps/1"))).toEqual([]);
    // What is left is the question's instructions, for the person to write: the node's form says so on the question, in
    // the words the server's validator uses for it.
    await edit(kind);
    expect([...document.body.querySelectorAll(`[data-schema="${id}"] [data-problems] li`)].map((li) => li.textContent)).toEqual(['property "question": a question needs a description (its instructions)']);
    await press(named("Undo"));
    expect(text()).toBe(json(doc));
  });
  it("leaves a pick as the DSL makes it: its one question is its instructions, not a schema", async () => {
    const doc = chain("a");
    const { texts } = await mount(json(doc));
    await press(named("Insert after a"));
    await press(buttonWith("pick"));
    expect(texts).toEqual([json(insert(doc, "/root", "steps", 1, placeholderNode(doc, "pick")).doc)]);
  });
  it("lists the kinds the host's server runs, and holds back one the structure refuses there, saying why", async () => {
    const doc = chain("a", "b");
    await mount(json(doc), { kinds: ["code", "agent", "report"] });
    await press(named("Insert before a"));
    const kinds = [...document.body.querySelectorAll("[aria-label='Node kinds'] button")].map((b) => b.textContent?.trim());
    expect(kinds).toEqual(["agent", "report", "code"]);
    const report = buttonWith("report")!;
    expect(report.disabled).toBe(true);
    expect(report.title).toMatch(/terminal node \(report or artifact\) must be the last step/);
  });
  it("names the node it inserts with no name the DSL's edits count as taken: a word of code, a read nothing writes, an output path's head", async () => {
    // Each of `agent`, `agent_1` and `agent_2` is a name only @dsl/edit's set holds: a node named after one would be
    // read by the code, answer the read, or become the workflow's answer.
    const doc = { v: 2, name: "t", output: { schemaId: "Out", path: "agent_2$answers.0" },
      root: { node: "chain", steps: [{ node: "code", label: "a", code: "(s) => s.agent" }, { node: "agent", label: "b", instructions: "Use {agent_1.text}", out: "B" }] } };
    const { texts } = await mount(json(doc));
    await press(named("Insert after b"));
    await press(buttonWith("agent"));
    expect(JSON.parse(texts[0]).root.steps[2]).toMatchObject({ node: "agent", label: "agent_3" });
  });
  it("names a child workflow's first node with no key its parent passes in", async () => {
    const doc = flow({ node: "workflow", label: "sub", input: { agent: "{topic}" }, out: "o", workflow: { v: 2, name: "c" } });
    const { texts } = await mount(json(doc));
    // The point in the child's empty root, by its key (its label reads as SQL to the store's guard).
    await press(document.body.querySelector<HTMLElement>("[data-point='in /root']"), "the point in sub");
    await press(buttonWith("agent"));
    expect(JSON.parse(texts[0]).root.workflow.root).toMatchObject({ node: "agent", label: "agent_2" });
  });
  it("starts an empty document with its root node", async () => {
    const doc = { v: 2, name: "t" };
    const { texts } = await mount(json(doc));
    await press(buttonWith("Add the first node"));
    await press(buttonWith("code"));
    expect(texts).toEqual([json(insert(doc, "", "root", 0, placeholderNode(doc, "code")).doc)]);
  });
  it("holds back every kind, saying why, when the text is JSON but not a workflow object", async () => {
    const { texts } = await mount("[]");
    await press(buttonWith("Add the first node"));
    const kinds = [...document.body.querySelectorAll<HTMLButtonElement>("[aria-label='Node kinds'] button")];
    expect(kinds.length).toBeGreaterThan(0);
    for (const kind of kinds) {
      expect(kind.disabled, kind.textContent ?? "").toBe(true);
      expect(kind.title).toMatch(/not a workflow object/);
    }
    expect(texts).toEqual([]);
  });
});

describe("the canvas: the node menu", () => {
  it("deletes a node", async () => {
    const doc = chain("a", "b", "c");
    const { texts } = await mount(json(doc));
    await menu("b", "Delete");
    expect(texts).toEqual([json(remove(doc, "/root/steps/1").doc)]);
    expect(selectedPath()).toBeNull();
  });
  it("duplicates a node and selects the copy", async () => {
    const doc = chain("a", "b");
    const { texts } = await mount(json(doc));
    await menu("a", "Duplicate");
    expect(texts).toEqual([json(duplicate(doc, "/root/steps/0").doc)]);
    expect(selectedPath()).toBe("/root/steps/1");
  });
  it("keeps each action's short name, and says what it means in a popover beside the item it hovers", async () => {
    await mount(json(chain("a", "b")));
    await select("a");
    await press(named("Actions for a"));
    const map = buttonWith("Wrap in map")!;
    expect(map.textContent).toBe("Wrap in map");
    expect(await hintOf(map)).toMatch(/once for each item in a list/);
    expect(map.getAttribute("aria-describedby")).toBe(document.body.querySelector("[data-menu-hint]")!.id);
    await act(async () => { document.body.querySelector("[role=menu]")!.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })); });
    expect(document.body.querySelector("[data-menu-hint]")).toBeNull();
  });
  it("wraps a node in a container, the selection staying on the node", async () => {
    const doc = chain("a", "b");
    const { texts } = await mount(json(doc));
    await menu("a", "Wrap in map");
    expect(texts).toEqual([json(wrap(doc, ["/root/steps/0"], "map").doc)]);
    expect(selectedPath()).toBe("/root/steps/0/body");
  });
  it("unwraps a container, and holds back a wrap the edit refuses, saying why", async () => {
    const doc = flow({ node: "chain", steps: [code("a"), { node: "loop", label: "l", body: code("b"), until: { predicate: "field_true", path: "done" }, maxIters: 2 }] });
    const { texts } = await mount(json(doc));
    // The last step has no next one to share a parallel with.
    await select("l");
    await press(named("Actions for l"));
    const parallel = buttonWith("Wrap in parallel")!;
    expect(parallel.disabled).toBe(true);
    expect(await hintOf(parallel)).toMatch(/Not here: .*a parallel needs at least two nodes/);
    await press(buttonWith("Unwrap"));
    expect(texts).toEqual([json(unwrap(doc, "/root/steps/1").doc)]);
  });
  it("wraps a step and the next one in a parallel", async () => {
    const doc = chain("a", "b", "c");
    const { texts } = await mount(json(doc));
    await menu("a", "Wrap in parallel with the next step");
    expect(texts).toEqual([json(wrap(doc, ["/root/steps/0", "/root/steps/1"], "parallel").doc)]);
    expect(selectedPath()).toBe("/root/steps/0/branches/0");
  });
  it("adds a parallel's branch from the palette and selects it", async () => {
    const doc = flow({ node: "chain", steps: [code("a"), { node: "parallel", label: "p", branches: [code("b"), code("c")] }] });
    const { texts } = await mount(json(doc));
    await menu("p", "Add branch");
    await press(buttonWith("code"));
    expect(texts).toEqual([json(addBranch(doc, "/root/steps/1", placeholderNode(doc, "code")).doc)]);
    expect(selectedPath()).toBe("/root/steps/1/branches/2");
  });
  it("adds a route's branch under a fresh name, removes one, and holds back the one otherwise names", async () => {
    const route = { node: "route", label: "r", valuePath: "v", branches: { x: { body: code("b") }, y: { body: code("c") }, z: { body: code("d") } }, otherwise: "z" };
    const doc = flow({ node: "chain", steps: [code("a"), route] });
    const { texts } = await mount(json(doc));
    await menu("r", "Add branch");
    await press(buttonWith("code"));
    const added = addBranch(doc, "/root/steps/1", placeholderNode(doc, "code"), "branch_1").doc;
    expect(texts).toEqual([json(added)]);
    await menu("r", "Remove branch x");
    expect(texts[1]).toBe(json(removeBranch(added, "/root/steps/1", "x").doc));
    await select("r");
    await press(named("Actions for r"));
    const z = buttonWith("Remove branch z")!;
    expect(z.disabled).toBe(true);
    expect(await hintOf(z)).toMatch(/Not here: .*otherwise names branch "z"/);
  });
});

describe("the canvas: moving nodes", () => {
  it("moves a node by the menu, down one or to a spot picked from the insert points, the selection following it", async () => {
    const doc = chain("a", "b", "c");
    const { texts } = await mount(json(doc));
    await menu("a", "Move down");
    const once = move(doc, "/root/steps/0", "/root", "steps", 2).doc;
    expect(texts).toEqual([json(once)]);
    expect(selectedPath()).toBe("/root/steps/1");
    await menu("a", "Move to…");
    // The keyboard is on the first place to go; Tab goes through the rest.
    expect(document.activeElement?.getAttribute("aria-label")).toMatch(/^Move a /);
    expect(named("Insert after c")).toBeNull();
    await press(named("Move a after c"));
    expect(texts[1]).toBe(json(move(once, "/root/steps/1", "/root", "steps", 3).doc));
    expect(selectedPath()).toBe("/root/steps/2");
  });
  it("moves a node dragged onto an insert point, the selection following it", async () => {
    const doc = chain("a", "b", "c");
    const { texts } = await mount(json(doc));
    await select("a");
    await fire(document.body.querySelector("[data-node-label='a']")!, "dragstart");
    const target = named("Move a after c")!;
    expect(target).toBeTruthy();
    await fire(target, "dragover");
    await fire(target, "drop");
    expect(texts).toEqual([json(move(doc, "/root/steps/0", "/root", "steps", 3).doc)]);
    expect(selectedPath()).toBe("/root/steps/2");
  });
  it("shows the message of an edit the DSL refuses, and leaves the text as it was", async () => {
    // b is the one step of the map's body: moving it out would leave the body's chain with none.
    const doc = flow({ node: "chain", steps: [code("a"), { node: "map", label: "m", itemsPath: "items", as: "out", body: { node: "chain", steps: [code("b")] } }] });
    const { texts, text } = await mount(json(doc));
    await menu("b", "Move to…");
    await press(named("Move b before a"));
    expect(texts).toEqual([]);
    expect(text()).toBe(json(doc));
    expect(document.body.querySelector("[role=alert]")?.textContent).toMatch(/a chain needs at least one step/);
  });
});

describe("the canvas: undo and redo", () => {
  it("restore the exact bytes, with the keys scoped to the canvas and the text keeping its own", async () => {
    // Written by hand: an undo gives back these bytes, not the same document written again.
    const typed = `{"v":2,"name":"t",\n "root": {"node":"chain","steps":[ {"node":"code","label":"a","code":"(s) => s"} ]}}`;
    const { texts, text } = await mount(typed);
    await press(named("Insert after a"));
    await press(buttonWith("code"));
    const inserted = texts[0]!;
    await keyOn(document.body.querySelector("textarea")!, { key: "z", ctrlKey: true });
    expect(text()).toBe(inserted);
    await keyOn(canvas(), { key: "z", ctrlKey: true });
    expect(text()).toBe(typed);
    await keyOn(canvas(), { key: "z", metaKey: true, shiftKey: true });
    expect(text()).toBe(inserted);
    await press(named("Undo"));
    expect(text()).toBe(typed);
    await press(named("Redo"));
    expect(text()).toBe(inserted);
  });
});

describe("the canvas: undo over what the host and the text write", () => {
  it("takes each text the host sets as a step of its own, and a run of typing in the text as one", async () => {
    const { text, retype } = await mount(json(chain("a")));
    await retype(json(chain("a", "b")));
    await retype(json(chain("a", "b", "c")));
    await keyOn(canvas(), { key: "z", ctrlKey: true });
    expect(text()).toBe(json(chain("a", "b")));
    const area = document.body.querySelector("textarea")!;
    await typeInto(area, json(chain("a", "x")));
    await typeInto(area, json(chain("a", "xy")));
    await keyOn(canvas(), { key: "z", ctrlKey: true });
    expect(text()).toBe(json(chain("a", "b")));
  });
});

describe("the canvas: the selected node's form", () => {
  it("keeps an unfinished condition in the dialog until corrected or discarded", async () => {
    const { texts } = await mount(json(flow({ node: "chain", steps: [
      { node: "escalate", label: "gate", kind: "review", stage: "check", summary: "Check",
        when: { predicate: "gte", path: "score", n: 1 } },
    ] })));
    await edit("gate");
    const number = document.body.querySelector<HTMLInputElement>("[data-field=when] input[inputmode=decimal]")!;
    await typeInto(number, "1e");
    await press(named("Close"));
    expect(document.activeElement === number).toBe(true);
    expect(number.value).toBe("1e");
    await keyOn(number, { key: "Escape" });
    expect(number.value).toBe("1");
    await closeDialog();
    expect(texts).toEqual([]);
  });
  // The agent writes under its label, and the judge reads that key in its state.
  const keyed = flow({ node: "chain", steps: [
    { node: "agent", label: "draft", instructions: "Write it.", out: "o" },
    { node: "judge", label: "check", state: { text: "{draft}" }, out: "o", as: "verdict" },
  ] });
  it("edits the node picked on the canvas: a new label carries its readers, and an undo gives the text back", async () => {
    const onSelectNode = vi.fn();
    const { texts, text } = await mount(json(keyed), { onSelectNode });
    await edit("draft");
    const form = document.body.querySelector("[data-node-form='/root/steps/0']");
    expect(form).toBeTruthy();
    const label = form!.querySelector<HTMLInputElement>("[data-field='label'] input")!;
    await typeInto(label, "summary");
    await leave(label);
    expect(texts).toEqual([json(rename(keyed, "/root/steps/0", "summary").doc)]);
    expect(JSON.parse(text()).root.steps[1].state.text).toBe("{summary}");
    expect(selectedPath()).toBe("/root/steps/0");
    expect(onSelectNode).toHaveBeenLastCalledWith("/root/steps/0");
    // Closed, the dialog gives the focus back to the node it opened from, on the canvas, where the undo keys work.
    const back = await closeDialog();
    expect(back).toBe(document.body.querySelector("[data-node-path='/root/steps/0']"));
    await keyOn(back, { key: "z", ctrlKey: true });
    expect(text()).toBe(json(keyed));
    await keyOn(back, { key: "z", ctrlKey: true, shiftKey: true });
    expect(text()).toBe(texts[0]);
  });
  it("makes each of its edits one step of the canvas's undo, and keeps the keyboard on its field", async () => {
    const { texts, text } = await mount(json(keyed));
    await edit("draft");
    const field = (name: string) => document.body.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[data-node-form='/root/steps/0'] [data-field='${name}'] :is(input, textarea)`)!;
    const label = field("label");
    label.focus();
    await typeInto(label, "summary");
    await keyOn(label, { key: "Enter" });
    expect(document.activeElement).toBe(field("label"));
    await typeInto(field("instructions"), "Write it well.");
    await leave(field("instructions"));
    expect(texts).toHaveLength(2);
    expect(JSON.parse(text()).root.steps[0]).toMatchObject({ label: "summary", instructions: "Write it well." });
    const back = await closeDialog();
    expect(canvas().contains(back), "the focus is back on the canvas").toBe(true);
    await keyOn(back, { key: "z", ctrlKey: true });
    expect(text()).toBe(texts[0]);
    await keyOn(back, { key: "z", ctrlKey: true });
    expect(text()).toBe(json(keyed));
  });
  it("starts again on another node that comes to its path, with none of the last node's drafts", async () => {
    const c = { ...code("c"), code: "(s) => ({ ...s, c: 1 })" };
    const doc = flow({ node: "chain", steps: [code("a"), code("b"), c] });
    const { retype } = await mount(json(doc));
    await edit("b");
    const codeOf = () => document.body.querySelector<HTMLTextAreaElement>("[data-node-form='/root/steps/1'] [data-field='code'] textarea")!;
    await typeInto(codeOf(), "(s) => ({ ...s, half: 1 })");
    expect(codeOf().value).toBe("(s) => ({ ...s, half: 1 })");
    // The host deletes the first step: the node at /root/steps/1 is now c.
    await retype(json(flow({ node: "chain", steps: [code("b"), c] })));
    expect(selectedPath()).toBe("/root/steps/1");
    expect(document.body.querySelector<HTMLInputElement>("[data-node-form='/root/steps/1'] [data-field='label'] input")!.value).toBe("c");
    expect(codeOf().value).toBe("(s) => ({ ...s, c: 1 })");
  });
  it("shows the server's issue on the field its path is in", async () => {
    vi.useFakeTimers();
    const validate = vi.fn(async (): Promise<WorkflowCheck> => ({ ok: false, issues: [{ path: "/root/steps/1/out", code: "schema_unknown", message: "out names no schema" }], warnings: [] }));
    await mount(json(keyed), { validate });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    await edit("check");
    expect(document.body.querySelector("[data-node-form='/root/steps/1'] [data-field='out']")?.textContent).toContain("out names no schema");
  });
  it("is left to the host when it draws the form itself", async () => {
    await mount(json(keyed), { nodeForm: false });
    await edit("draft");
    expect(document.body.querySelector("[data-node-form]")).toBeNull();
  });
});

describe("the canvas: the workflow's input", () => {
  const starter = () => structuredClone(WORKFLOW_STARTER) as unknown as Record<string, unknown>;
  const withInput = (input: unknown) => { const doc = starter(); return { ...doc, schemas: { ...(doc.schemas as object), Input: input } }; };
  const panel = () => named("Workflow input");
  const nameOf = (field: string) => panel()!.querySelector<HTMLInputElement>(`input[aria-label="input field ${field}"]`)!;
  it("writes the JSON typing it writes, each change one step of the canvas's undo", async () => {
    const { texts, text } = await mount(json(starter()));
    await openIo();
    await typeInto(nameOf("task"), "documents");
    await leave(nameOf("task"));
    await pick(picker(panel()!, "documents type")!, "list");
    // Typed by hand: the field renamed in its place, then made the list of file paths attached files need.
    const renamed = withInput({ type: "object", required: ["documents"], additionalProperties: false,
      properties: { documents: { type: "string", minLength: 1, description: "What the step is asked to do." } },
      examples: [{ documents: "Write three lines on what this workflow could do next." }] });
    const listed = withInput({ type: "object", required: ["documents"], additionalProperties: false,
      properties: { documents: { type: "array", items: { type: "string" }, description: "What the step is asked to do." } },
      examples: [{ documents: [] }] });
    expect(texts).toEqual([json(renamed), json(listed)]);
    await keyOn(await backToCanvas(), { key: "z", ctrlKey: true });
    expect(text()).toBe(json(renamed));
    await press(named("Undo"));
    expect(text()).toBe(json(starter()));
    await press(named("Redo"));
    expect(text()).toBe(json(renamed));
  });
  it("opens from the header in a dialog of its own, and a click on a node opens nothing until it is double-clicked", async () => {
    const { texts, text } = await mount(json(starter()));
    await select("step");
    // One click only selects: no form and no panel are drawn under or beside the canvas.
    expect(selectedPath()).toBe("/root/steps/0");
    expect(document.body.querySelector("[data-node-form]")).toBeNull();
    expect(panel()).toBeNull();
    await openIo();
    expect(panel()?.closest("[role=dialog]")).toBeTruthy();
    await press(named("task required"));
    await pick(picker(panel()!, "task type")!, "integer");
    // Optional, then a whole number: the example keeps the value it has, of the new type.
    expect(texts).toEqual([json(withInput({ type: "object", required: [], additionalProperties: false,
      properties: { task: { type: "string", minLength: 1, description: "What the step is asked to do." } },
      examples: [{ task: "Write three lines on what this workflow could do next." }] })), json(withInput({ type: "object", required: [], additionalProperties: false,
      properties: { task: { type: "integer", description: "What the step is asked to do." } }, examples: [{ task: 0 }] }))]);
    expect(selectedPath()).toBe("/root/steps/0");
    await press(named("Close"));
    expect(panel()).toBeNull();
    await press(named("Undo"));
    expect(text()).toBe(texts[0]);
    await edit("step");
    expect(document.body.querySelector("[data-node-form='/root/steps/0']")?.closest("[role=dialog]")).toBeTruthy();
    expect(panel()).toBeNull();
  });
  it("adds and removes fields, the run's pre-filled input fitting the schema after each", async () => {
    const { text } = await mount(json(starter()));
    await openIo();
    const prefill = () => JSON.parse(exampleInput(JSON.parse(text()))!.text);
    await press(buttonWith("Add a field"));
    const added = named("new input field") as HTMLInputElement;
    await typeInto(added, "pages");
    await keyOn(added, { key: "Enter" });
    expect(prefill()).toEqual({ task: "Write three lines on what this workflow could do next.", pages: "" });
    await pick(picker(panel()!, "pages type")!, "boolean");
    await press(named("Remove task"));
    expect(JSON.parse(text()).schemas.Input).toEqual({ type: "object", required: ["pages"], additionalProperties: false, properties: { pages: { type: "boolean" } }, examples: [{ pages: false }] });
    expect(prefill()).toEqual({ pages: false });
  });
  it("refuses a name taken or not a key, and writes nothing", async () => {
    const { texts } = await mount(json(withInput({ type: "object", properties: { a: { type: "string" }, b: { type: "string" } } })));
    await openIo();
    for (const bad of ["b", "two words", "constructor"]) {
      await typeInto(nameOf("a"), bad);
      await leave(nameOf("a"));
      expect(panel()!.querySelector("[role=alert]")?.textContent, bad).toBeTruthy();
    }
    expect(texts).toEqual([]);
  });
  it("leaves a field of another shape as it is until a type is picked", async () => {
    const shaped = { type: "array", items: { type: "object" }, maxItems: 3 };
    const { text } = await mount(json(withInput({ type: "object", properties: { rows: shaped } })));
    await openIo();
    expect(picker(panel()!, "rows type")!.getAttribute("data-value")).toBe("other");
    await typeInto(nameOf("rows"), "lines");
    await leave(nameOf("rows"));
    expect(JSON.parse(text()).schemas.Input.properties).toEqual({ lines: shaped });
  });
  it("keeps the default fitting a rename", async () => {
    const { text } = await mount(json(withInput({ type: "object", required: ["task"], additionalProperties: false, properties: { task: { type: "string" } }, default: { task: "hello" } })));
    await openIo();
    await typeInto(nameOf("task"), "documents");
    await leave(nameOf("task"));
    expect(JSON.parse(text()).schemas.Input.default).toEqual({ documents: "hello" });
    expect(JSON.parse(exampleInput(JSON.parse(text()))!.text)).toEqual({ documents: "hello" });
  });
  it("keeps each row with its field: the keyboard through a rename, a refused draft through a removal, a freed name apart", async () => {
    const said = vi.spyOn(console, "error");
    const { text } = await mount(json(withInput({ type: "object", properties: { a: { type: "string" }, b: { type: "string" }, c: { type: "string" } } })));
    await openIo();
    const fields = () => Object.keys(JSON.parse(text()).schemas.Input.properties);
    const rows = () => [...panel()!.querySelectorAll<HTMLInputElement>("input[aria-label^='input field']")].map((input) => input.value);
    // Enter on a rename leaves the keyboard on the field's name.
    nameOf("c").focus();
    await typeInto(nameOf("c"), "d");
    await keyOn(nameOf("c"), { key: "Enter" });
    expect(document.activeElement).toBe(nameOf("d"));
    // Renaming b to a is refused; removing a leaves b's draft on b, and d as it is.
    await typeInto(nameOf("b"), "a");
    await leave(nameOf("b"));
    expect(panel()!.querySelector("[role=alert]")).toBeTruthy();
    await press(named("Remove a"));
    expect([fields(), rows()]).toEqual([["b", "d"], ["a", "d"]]);
    await keyOn(nameOf("b"), { key: "Escape" });
    // Renaming d to e, adding d and removing e: the rows are the fields left.
    await typeInto(nameOf("d"), "e");
    await leave(nameOf("d"));
    await press(buttonWith("Add a field"));
    await typeInto(named("new input field") as HTMLInputElement, "d");
    await keyOn(named("new input field")!, { key: "Enter" });
    await press(named("Remove e"));
    expect([fields(), rows()]).toEqual([["b", "d"], ["b", "d"]]);
    expect(said.mock.calls.flat().join(" ")).not.toMatch(/same key/);
    said.mockRestore();
  });
  it("moves the keyboard with a renamed field only while it is in that field's row", async () => {
    const { text } = await mount(json(withInput({ type: "object", properties: { a: { type: "string" }, b: { type: "string" } } })));
    await openIo();
    const fields = () => Object.keys(JSON.parse(text()).schemas.Input.properties);
    // Tab from the name to its type: the keyboard is on the renamed field's type.
    await act(async () => nameOf("a").focus());
    await typeInto(nameOf("a"), "c");
    await act(async () => picker(panel()!, "a type")!.focus());
    expect(fields()).toEqual(["c", "b"]);
    expect(document.activeElement).toBe(picker(panel()!, "c type"));
    // Leaving for another row's name, or for outside the panel: the keyboard stays where it went.
    await act(async () => nameOf("c").focus());
    await typeInto(nameOf("c"), "d");
    await act(async () => nameOf("b").focus());
    expect(fields()).toEqual(["d", "b"]);
    expect(document.activeElement).toBe(nameOf("b"));
    await typeInto(nameOf("b"), "e");
    await act(async () => canvas().focus());
    expect(fields()).toEqual(["d", "e"]);
    expect(document.activeElement).toBe(canvas());
  });
  it("leaves to the JSON a schema with rules beyond its fields, and draws nothing for JSON that is not a workflow", async () => {
    await mount(json(withInput({ type: "object", properties: { task: { type: "string" } }, allOf: [{ required: ["task"] }] })));
    await openIo();
    expect(panel()!.textContent).toContain("rules beyond its fields (allOf)");
    expect(panel()!.querySelector("input")).toBeNull();
    act(() => root?.unmount());
    await mount("null");
    await openIo();
    expect(panel()).toBeNull();
  });
  it("says why it does not edit an input something else names, or none", async () => {
    const shared = starter();
    shared.output = { schemaId: "Input" };
    await mount(json(shared));
    await openIo();
    expect(panel()!.textContent).toContain("Also named by /output/schemaId");
    expect(panel()!.querySelector("input")).toBeNull();
    act(() => root?.unmount());
    const { input: _, ...none } = starter();
    await mount(json(none));
    await openIo();
    expect(panel()!.textContent).toContain("This workflow takes no input.");
  });
});

describe("the canvas: the workflow's output", () => {
  // A map over the input's documents: its results are a list under `verdicts`, and what its body writes ends with it.
  const mapped = { v: 2, name: "t", schemas: { Input: { type: "object", required: ["documents"], properties: { documents: { type: "array", items: { type: "string" } } } }, Verdict: { type: "object" }, Answer: { type: "object" } },
    input: { schemaId: "Input" }, output: { schemaId: "Answer" },
    root: { node: "chain", steps: [{ node: "map", label: "each", itemsPath: "documents", as: "verdicts", body: { node: "agent", label: "read", instructions: "Read {item}.", out: "Verdict" } }] } };
  const out = () => named("Workflow output")!;
  it("writes the JSON typing it writes, a path the workflow sets and a new schema, each one step of the canvas's undo", async () => {
    const { texts, text } = await mount(json(mapped));
    await openIo();
    expect((await optionsOf(picker(out(), "output path")!)).map((o) => o.value)).toEqual(["", "documents", "verdicts", "$other"]);
    await pick(picker(out(), "output path")!, "verdicts");
    await press(buttonWith("New schema: a list"));
    // Typed by hand.
    const pathed = { ...mapped, output: { schemaId: "Answer", path: "verdicts" } };
    const listed = { ...mapped, schemas: { ...mapped.schemas, Output: { type: "array" } }, output: { schemaId: "Output", path: "verdicts" } };
    expect(texts).toEqual([json(pathed), json(listed)]);
    await keyOn(await backToCanvas(), { key: "z", ctrlKey: true });
    expect(text()).toBe(json(pathed));
    await press(named("Redo"));
    expect(text()).toBe(json(listed));
  });
  it("picks a schema the workflow has, and edits the one only the output names", async () => {
    const { text } = await mount(json(mapped));
    await openIo();
    await pick(picker(out(), "output schema")!, "Verdict");
    expect(JSON.parse(text()).output).toEqual({ schemaId: "Verdict" });
    expect(out().textContent).toContain("Also named by /root/steps/0/body/out");
    await pick(picker(out(), "output schema")!, "Answer");
    const schema = out().querySelector<HTMLTextAreaElement>("textarea[aria-label='Schema Answer']")!;
    await typeInto(schema, '{ "type": "array" }');
    await leave(schema);
    expect(JSON.parse(text()).schemas.Answer).toEqual({ type: "array" });
  });
  it("starts the schema's box again on a new schema, with no draft the last one refused", async () => {
    await mount(json(mapped));
    await openIo();
    const box = (id: string) => out().querySelector<HTMLTextAreaElement>(`textarea[aria-label='Schema ${id}']`)!;
    await typeInto(box("Answer"), "{ not json");
    await leave(box("Answer"));
    await press(buttonWith("New schema: a list"));
    expect(JSON.parse(box("Output").value)).toEqual({ type: "array" });
  });
  const typed = () => out().querySelector<HTMLInputElement>("input[aria-label='output path, typed']");
  const note = () => out().querySelector("[data-path-note]")?.textContent;
  it("types a path a code node's source does not name under Other, one step of the canvas's undo", async () => {
    const coded = { v: 2, name: "t", schemas: { Answer: { type: "object" } }, output: { schemaId: "Answer" },
      root: { node: "chain", steps: [{ node: "code", label: "sum", code: "(s) => Object.assign({}, { summary: 'ok' })" }] } };
    const { texts, text } = await mount(json(coded));
    await openIo();
    expect((await optionsOf(picker(out(), "output path")!)).map((o) => o.value)).toEqual(["", "sum", "$other"]);
    await pick(picker(out(), "output path")!, "$other");
    expect([texts, typed()?.value]).toEqual([[], ""]);
    await typeInto(typed()!, " summary ");
    await keyOn(typed()!, { key: "Enter" });
    expect(texts).toEqual([json({ ...coded, output: { schemaId: "Answer", path: "summary" } })]);
    expect([valueOf(picker(out(), "output path")!), typed()?.value]).toEqual(["$other", "summary"]);
    expect(note()).toBe("Not a name the panel sees set. A code node's returned record may set it. If none does, the run ends with no answer, and fails unless the output schema takes anything.");
    await keyOn(await backToCanvas(), { key: "z", ctrlKey: true });
    expect(text()).toBe(json(coded));
  });
  it("keeps a path and a schema off the lists, edits the path under Other, and drops it for the whole state", async () => {
    const { texts, text } = await mount(json({ ...mapped, output: { schemaId: "Gone", path: "verdicts.0" } }));
    await openIo();
    expect([valueOf(picker(out(), "output path")!), typed()?.value, note()]).toEqual(["$other", "verdicts.0", "A path into verdicts."]);
    expect(wordsOf(picker(out(), "output schema"))).toBe("Gone");
    await typeInto(typed()!, "verdicts.1");
    await leave(typed()!);
    expect(JSON.parse(text()).output).toEqual({ schemaId: "Gone", path: "verdicts.1" });
    await typeInto(typed()!, "nope");
    await keyOn(typed()!, { key: "Escape" });
    expect(typed()?.value).toBe("verdicts.1");
    await typeInto(typed()!, "  ");
    await leave(typed()!);
    expect([texts.length, typed()?.value, out().querySelector("[role=alert]")?.textContent]).toEqual([1, "  ", "Type a path, or pick the whole state."]);
    // Put back by Escape, or by typing the saved path again: the refusal goes with the draft.
    await keyOn(typed()!, { key: "Escape" });
    expect([typed()?.value, out().querySelector("[role=alert]")]).toEqual(["verdicts.1", null]);
    for (const back of ["verdicts.1", " verdicts.1 "]) {
      await typeInto(typed()!, "");
      await leave(typed()!);
      expect(out().querySelector("[role=alert]")?.textContent).toBe("Type a path, or pick the whole state.");
      await typeInto(typed()!, back);
      await leave(typed()!);
      expect([texts.length, out().querySelector("[role=alert]")]).toEqual([1, null]);
    }
    await typeInto(typed()!, "documents");
    await keyOn(typed()!, { key: "Enter" });
    expect([JSON.parse(text()).output.path, valueOf(picker(out(), "output path")!), typed(), note()]).toEqual(["documents", "documents", null, undefined]);
    await pick(picker(out(), "output path")!, "");
    expect(JSON.parse(text()).output).toEqual({ schemaId: "Gone" });
  });
});

describe("the canvas: the server's issues", () => {
  it("draws each issue on the node its path is in, and the refusal of a save too", async () => {
    vi.useFakeTimers();
    const doc = chain("a", "b");
    const validate = vi.fn(async (): Promise<WorkflowCheck> => ({ ok: false, issues: [{ path: "/root/steps/1/code", code: "code_invalid", message: "b's code does not parse" }], warnings: [] }));
    await mount(json(doc), { validate, serverIssues: [{ path: "/root/steps/0/label", message: "a is taken" }] });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    const b = document.body.querySelector<HTMLElement>("[data-issue-path='/root/steps/1']");
    expect(b?.getAttribute("aria-label")).toMatch(/b's code does not parse/);
    expect(document.body.querySelector("[data-issue-path='/root/steps/0']")?.getAttribute("aria-label")).toMatch(/a is taken/);
  });
  it("draws a warning the server writes as `CODE at <pointer>: <message>` on the node it names, and any other on none", async () => {
    vi.useFakeTimers();
    const route = { node: "route", label: "r", valuePath: "v", branches: { "x: y": { body: code("c") }, z: { body: code("d") } } };
    const doc = flow({ node: "chain", steps: [code("a"), code("b"), route] });
    const warnings = [
      'STATE_PATH_UNPRODUCED at /root/steps/1: root.steps[1] (b): interpolates {answer} but no upstream node produces "answer"',
      // A ":" in the pointer (here a branch's name) is written %3A, so the pointer ends at the first ":".
      "STATE_PATH_UNPRODUCED at /root/steps/2/branches/x%3A y/body: root.steps[2].branches.x: y (c): interpolates {nowhere}",
      'map "m": each item\'s result is its whole state',
    ];
    const validate = vi.fn(async (): Promise<WorkflowCheck> => ({ ok: true, issues: [], warnings }));
    await mount(json(doc), { validate });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    const marks = [...document.body.querySelectorAll<HTMLElement>("[data-issue-path]")];
    expect(marks.map((m) => m.getAttribute("data-issue-path"))).toEqual(["/root/steps/1", "/root/steps/2/branches/x: y/body"]);
    expect(marks[0].getAttribute("aria-label")).toBe('1 warning on b: root.steps[1] (b): interpolates {answer} but no upstream node produces "answer"');
    expect(marks[1].getAttribute("aria-label")).toMatch(/^1 warning on c: root\.steps\[2\]\.branches\.x: y \(c\): interpolates \{nowhere\}$/);
    // The text the server sent still lists the one it pins on no node.
    expect(box.textContent).toContain('map "m": each item\'s result is its whole state');
  });
});

describe("the canvas, read-only and while the JSON is broken", () => {
  it("read-only shows no insert point, node control, menu or undo, and takes no key", async () => {
    const { texts } = await mount(json(chain("a", "b")), { readOnly: true });
    expect(document.body.querySelector("svg g[data-path='/root/steps/0']")).toBeTruthy();
    expect(document.body.querySelector("[data-node-path]")).toBeNull();
    expect(document.body.querySelector("[aria-label^='Insert']")).toBeNull();
    expect(document.body.querySelector("[aria-label^='Actions for']")).toBeNull();
    expect(named("Undo")).toBeNull();
    expect(document.body.querySelector("[data-node-form]")).toBeNull();
    const graph = document.body.querySelector("svg")!;
    await keyOn(graph, { key: "z", ctrlKey: true });
    expect(texts).toEqual([]);
  });
  it("offers no edit on the last JSON that parsed, while the text does not", async () => {
    const { retype } = await mount(json(chain("a")));
    expect(document.body.querySelector("[aria-label^='Insert']")).toBeTruthy();
    await retype(`${json(chain("a"))},`);
    expect(document.body.querySelector("svg g[data-path='/root/steps/0']")).toBeTruthy();
    expect(document.body.querySelector("[aria-label^='Insert']")).toBeNull();
    expect(document.body.querySelector("[data-node-path]")).toBeNull();
  });
});
