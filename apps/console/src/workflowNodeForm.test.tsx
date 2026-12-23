import { act, createElement, type ReactElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { EditError, editableFields, insert, placeholderNode, wrap, rename, renameBranch, setBranchCriteria, setSchema, renameKey, requiredFields, setField, type EditResult, type RenameResult, type WorkflowDocument, type WorkflowNodeJson } from "@dsl/edit";
// The edits as they are, renameKey counted: the form asks it whether a node writes under its label.
vi.mock("@dsl/edit", async (actual) => {
  const edit = await actual<typeof import("@dsl/edit")>();
  return { ...edit, renameKey: vi.fn(edit.renameKey) };
});
import { workflowGraph } from "@dsl/graph";
import { WORKFLOW_NODE_KINDS } from "@dsl/vocabulary";
import { resultPathMissing } from "@dsl/workflow-predicate-diagnostics";
import { Checkbox as ConsoleCheckbox, Field as ConsoleField, Input as ConsoleInput, Textarea as ConsoleTextarea } from "@/components/ui/field";
import { Picker as ConsolePicker } from "@/components/ui/picker";
import { Switch as ConsoleSwitch } from "@/components/ui/switch";
import type { Capabilities } from "@/lib/v2";
import { NodeForm, type NodeFormIssue, type NodeFormOptions } from "@/workflow-ui/components/NodeForm";
import { Checkbox, Field, Input, Textarea } from "@/workflow-ui/ui/field";
import { Picker } from "@/workflow-ui/ui/picker";
import { Switch } from "@/workflow-ui/ui/switch";
import { editField, nodeFields, writesUnderLabel } from "@/workflow-ui/lib/nodeFields";
import { completions, placeholderCompletions } from "@/workflow-ui/lib/stateNames";
import { optionsOf, pick, picker, wordsOf } from "@/test/picker";
import * as stories from "@/components/WorkflowNodeForm.stories";
// The edit module's own fixtures, read as text so the console's build never reads them (a `?raw` read in a test is
// handed to the test's run alone).
import allKindsText from "../../../packages/dsl/test/fixtures/edit/all-kinds.workflow.json?raw";
import artifactText from "../../../packages/dsl/test/fixtures/edit/artifact.workflow.json?raw";
import keyedText from "../../../packages/dsl/test/fixtures/edit/keyed.workflow.json?raw";

// The property form of a workflow node (packages/workflow-ui/src/components/NodeForm.tsx): a field for each field the node's kind lets
// an edit write, drawn from the workflow's schema, and every change made through the DSL's own edits.

const allKinds = JSON.parse(allKindsText) as WorkflowDocument;
const artifact = JSON.parse(artifactText) as WorkflowDocument;
const keyed = JSON.parse(keyedText) as WorkflowDocument;

/** The node at a JSON Pointer. */
const at = (doc: WorkflowDocument, path: string): WorkflowNodeJson =>
  path.split("/").slice(1).reduce<unknown>((value, key) => (value as Record<string, unknown>)[key.replace(/~1/g, "/").replace(/~0/g, "~")], doc) as WorkflowNodeJson;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => { act(() => root?.unmount()); root = undefined; document.body.innerHTML = ""; });

type Edit = (next: WorkflowDocument, result: EditResult | RenameResult) => void;
/** The form over a document it keeps, as an editor page does: each edit's document is the next one shown. */
function Host({ initial, path, onDoc, readOnly, issues, options }: { initial: WorkflowDocument; path: string; onDoc: Edit; readOnly?: boolean; issues?: NodeFormIssue[]; options?: NodeFormOptions }) {
  const [doc, setDoc] = useState(initial);
  return createElement(NodeForm, { doc, path, readOnly, issues, options, onDoc: (next, result) => { onDoc(next, result); setDoc(next); } });
}
function mount(initial: WorkflowDocument, path: string, props: { onDoc?: Edit; readOnly?: boolean; issues?: NodeFormIssue[]; options?: NodeFormOptions } = {}) {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(createElement(Host, { initial, path, onDoc: props.onDoc ?? (() => {}), readOnly: props.readOnly, issues: props.issues, options: props.options })));
  return host;
}

/** Takes a mounted form off the page, so the next test step mounts another. */
const drop = (host: Element) => { act(() => root!.unmount()); root = undefined; host.remove(); };
const fieldOf = (host: Element, name: string) => {
  const found = host.querySelector<HTMLElement>(`[data-field="${name}"]`);
  if (!found) throw new Error(`no field ${name}`);
  return found;
};
/** The control a label names in a mounted form. */
const labelled = (host: Element, label: string) => host.querySelector<HTMLElement>(`[aria-label="${label}"]`);
const press = async (el: HTMLElement | null) => { expect(el).toBeTruthy(); await act(async () => { el!.click(); }); };
const buttonNamed = (host: Element, words: string) => [...host.querySelectorAll("button")].find((button) => button.textContent?.trim() === words) ?? null;
const shownFields = (host: Element) => [...host.querySelectorAll("[data-field]")].map((el) => el.getAttribute("data-field"));
/** Types into a text control as a person does, so React hears it. */
async function type(control: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = control instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(control, value);
  await act(async () => { control.dispatchEvent(new Event("input", { bubbles: true })); });
}
const leave = async (control: Element) => { await act(async () => { control.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); }); };
const enter = async (control: Element) => { await act(async () => { control.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); }); };
/** A keydown as a browser sends one (cancelable), and the event, so a test reads whether the form kept its default. */
const keyDown = async (control: Element, init: KeyboardEventInit) => {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  await act(async () => { control.dispatchEvent(event); });
  return event;
};
const textControl = (host: Element, name: string) => fieldOf(host, name).querySelector<HTMLInputElement | HTMLTextAreaElement>("input, textarea")!;
const errorOf = (host: Element, name: string) => fieldOf(host, name).querySelector('[role="alert"]')?.textContent ?? null;

/** Every node of a document, with its path. */
const nodesOf = (doc: WorkflowDocument) => workflowGraph(doc).nodes.map((node) => ({ path: node.path, node: at(doc, node.path) }));

describe("NodeForm, generated from the schema", () => {
  const CHILD_SLOTS = ["steps", "body", "branches", "workflow"];
  it("draws a field for each editable field of every kind's node, and none for a child slot", () => {
    const kinds = new Set<string>();
    let byValue = false;
    for (const doc of [allKinds, artifact]) {
      for (const { path, node } of nodesOf(doc)) {
        kinds.add(String(node.node));
        if (node.node === "route" && node.valuePath !== undefined) byValue = true;
        const host = mount(doc, path);
        // The document accepts a legacy Markdown path, but only a file artifact can edit it.
        const visible = editableFields(node).filter(name => !(node.node === "artifact" && node.type === "markdown" && name === "path"));
        expect(shownFields(host).sort(), `${path} (${String(node.node)})`).toEqual(visible.slice().sort());
        for (const slot of CHILD_SLOTS) expect(host.querySelector(`[data-field="${slot}"]`), `${path} ${slot}`).toBeNull();
        const required = requiredFields(node);
        for (const name of visible) {
          const field = fieldOf(host, name);
          expect(field.hasAttribute("data-required"), `${path} ${name} marked required`).toBe(required.includes(name));
          if (required.includes(name)) expect(field.querySelector('[id$="-label"]')?.textContent, `${path} ${name}`).toContain("*");
        }
        act(() => root!.unmount());
        root = undefined;
        host.remove();
      }
    }
    expect([...kinds].sort()).toEqual([...WORKFLOW_NODE_KINDS].sort());
    expect(byValue, "a route by value as well as a judged route").toBe(true);
  });
  it("keeps a prose download name through a type change and requires Path for a file", async () => {
    const path = "/root/steps/1";
    const doc = setField(artifact, path, "path", "notes.md").doc;
    const host = mount(doc, path);
    const kind = textControl(host, "type");
    expect(shownFields(host)).not.toContain("path");
    await type(kind, "pdf");
    await leave(kind);
    expect(fieldOf(host, "path").hasAttribute("data-required")).toBe(true);
    expect(textControl(host, "path").value).toBe("notes.md");
    await type(kind, "report");
    await leave(kind);
    expect(shownFields(host)).not.toContain("path");
    drop(host);
  });
  it("labels each field in words, the raw name being what the document says, not what a person reads", () => {
    const labelOf = (host: Element, name: string) => fieldOf(host, name).querySelector("label, [id$='-label']")?.firstChild?.textContent ?? null;
    const judge = mount(allKinds, "/root/steps/4");
    expect(labelOf(judge, "timeoutMs")).toBe("Timeout (ms)");
    expect(labelOf(judge, "state")).toBe("Reads from earlier steps");
    drop(judge);
    const map = mount(allKinds, "/root/steps/10");
    expect(labelOf(map, "itemsPath")).toBe("Items path");
    expect(labelOf(map, "failedAs")).toBe("Failed as");
    drop(map);
    expect(labelOf(mount(allKinds, "/root/steps/1"), "sopSection")).toBe("SOP section");
    drop(document.querySelector("[data-node-form]")!.parentElement!);
    const shown = mount(allKinds, "/root/steps/4", { readOnly: true });
    expect(fieldOf(shown, "out").querySelector("dt")?.firstChild?.textContent).toBe("Result format");
  });
  it("gives each field the input its schema type calls for", () => {
    const agent = nodeFields(at(allKinds, "/root/steps/1"));
    const input = (name: string) => agent.find((field) => field.name === name)?.input;
    expect(input("label")).toEqual({ kind: "text", lines: "one" });
    expect(input("instructions")).toEqual({ kind: "text", lines: "many" });
    expect(input("max_turns")).toEqual({ kind: "number", integer: true, min: 1 });
    expect(input("budget_usd")).toEqual({ kind: "number", integer: false, above: 0 });
    expect(input("effort")).toEqual({ kind: "enum", options: ["minimal", "low", "medium", "high"] });
    expect(input("state")).toEqual({ kind: "json", takes: "object" });
    expect(input("tools")).toEqual({ kind: "json", takes: "array" });
    expect(input("sopSection")).toEqual({ kind: "json" });
    expect(nodeFields(at(allKinds, "/root/steps/5")).find((field) => field.name === "allowNone")?.input).toEqual({ kind: "boolean" });
    expect(nodeFields(at(allKinds, "/root/steps/9/branches/0")).find((field) => field.name === "where")?.input).toEqual({ kind: "enum", options: ["sandbox"] });

    const host = mount(allKinds, "/root/steps/1");
    expect(fieldOf(host, "label").querySelector("input")).toBeTruthy();
    expect(fieldOf(host, "instructions").querySelector("textarea")).toBeTruthy();
    expect(fieldOf(host, "max_turns").querySelector('input[inputmode="numeric"]')).toBeTruthy();
    expect(fieldOf(host, "budget_usd").querySelector('input[inputmode="decimal"]')).toBeTruthy();
    expect(picker(fieldOf(host, "effort"), "Effort")).toBeTruthy();
    expect(fieldOf(host, "state").getAttribute("data-choice")).toBe("state");
    expect(fieldOf(host, "metadata").querySelector("textarea")).toBeTruthy();
  });
});

describe("NodeForm, its edits", () => {
  it("writes a string field through setField, and hands on exactly its result", async () => {
    const onDoc = vi.fn<Edit>();
    const host = mount(allKinds, "/root/steps/1", { onDoc });
    await type(textControl(host, "instructions"), "Research {topic} in depth.");
    expect(onDoc).not.toHaveBeenCalled();
    await leave(textControl(host, "instructions"));
    const expected = setField(allKinds, "/root/steps/1", "instructions", "Research {topic} in depth.");
    expect(onDoc).toHaveBeenCalledTimes(1);
    expect(onDoc.mock.calls[0]![0]).toEqual(expected.doc);
    expect(onDoc.mock.calls[0]![1]).toEqual(expected);
  });
  it("writes a number field as a number, on Enter", async () => {
    const onDoc = vi.fn<Edit>();
    const path = "/root/steps/9/branches/0";
    const host = mount(allKinds, path, { onDoc });
    await type(textControl(host, "deadline_s"), "45");
    await enter(textControl(host, "deadline_s"));
    const expected = setField(allKinds, path, "deadline_s", 45);
    expect(onDoc).toHaveBeenCalledTimes(1);
    expect(onDoc.mock.calls[0]).toEqual([expected.doc, expected]);
  });
  it("writes an enum field from its picker, the vocabulary's order kept", async () => {
    const onDoc = vi.fn<Edit>();
    const host = mount(allKinds, "/root/steps/1", { onDoc });
    const effort = picker(fieldOf(host, "effort"), "Effort")!;
    expect((await optionsOf(effort)).map((option) => option.value)).toEqual(["", "minimal", "low", "medium", "high"]);
    await pick(effort, "high");
    const expected = setField(allKinds, "/root/steps/1", "effort", "high");
    expect(onDoc).toHaveBeenCalledTimes(1);
    expect(onDoc.mock.calls[0]).toEqual([expected.doc, expected]);
  });
  it("offers a palette call's empty via as a picker to pick one from, never as JSON, and writes the transport picked", async () => {
    const doc = insert(allKinds, "/root", "steps", 1, placeholderNode(allKinds, "call")).doc;
    expect(at(doc, "/root/steps/1").via).toBe("");
    const onDoc = vi.fn<Edit>();
    const host = mount(doc, "/root/steps/1", { onDoc });
    expect(fieldOf(host, "via").getAttribute("data-input")).toBe("enum");
    expect(fieldOf(host, "via").querySelector("textarea")).toBeNull();
    const via = picker(fieldOf(host, "via"), "Via")!;
    expect(wordsOf(via)).toBe("Pick one");
    expect((await optionsOf(via)).map((option) => option.value)).toEqual(["tool", "executor", "shell"]);
    await pick(via, "tool");
    const expected = setField(doc, "/root/steps/1", "via", "tool");
    expect(onDoc.mock.calls).toEqual([[expected.doc, expected]]);
    expect(wordsOf(picker(fieldOf(host, "via"), "Via"))).toBe("tool");
  });
  it("writes a boolean field from its switch", async () => {
    const onDoc = vi.fn<Edit>();
    const host = mount(allKinds, "/root/steps/5", { onDoc });
    const toggle = fieldOf(host, "allowNone").querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await act(async () => { toggle.click(); });
    const expected = setField(allKinds, "/root/steps/5", "allowNone", true);
    expect(onDoc).toHaveBeenCalledTimes(1);
    expect(onDoc.mock.calls[0]).toEqual([expected.doc, expected]);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
  });
  it("writes a JSON field once its text parses", async () => {
    const onDoc = vi.fn<Edit>();
    const host = mount(allKinds, "/root/steps/4", { onDoc });
    await type(textControl(host, "metadata"), '{ "owner": "{facts}", "more": "{notes.summary}" }');
    await leave(textControl(host, "metadata"));
    const expected = setField(allKinds, "/root/steps/4", "metadata", { owner: "{facts}", more: "{notes.summary}" });
    expect(onDoc.mock.calls).toEqual([[expected.doc, expected]]);
  });
  it("edits Runs after one path per line without storing the textarea as a string", async () => {
    const onDoc = vi.fn<Edit>();
    const host = mount(allKinds, "/root/steps/1", { onDoc });
    const field = textControl(host, "requires");
    await type(field, "topic\n\nnotes.summary");
    await leave(field);
    expect(at(onDoc.mock.calls[0]![0], "/root/steps/1").requires).toEqual(["topic", "notes.summary"]);
  });
  it("leaves an untouched field alone when the focus leaves it", async () => {
    const onDoc = vi.fn<Edit>();
    const host = mount(allKinds, "/root/steps/1", { onDoc });
    for (const name of ["label", "instructions", "metadata"]) await leave(textControl(host, name));
    expect(onDoc).not.toHaveBeenCalled();
  });
  it("renames the label through rename: the references follow, and the code that still names the old key is shown", async () => {
    const onDoc = vi.fn<Edit>();
    const host = mount(keyed, "/root/steps/0", { onDoc });
    await type(textControl(host, "label"), "note");
    await enter(textControl(host, "label"));
    const expected = rename(keyed, "/root/steps/0", "note");
    expect(onDoc.mock.calls).toEqual([[expected.doc, expected]]);
    const [next] = onDoc.mock.calls[0]!;
    expect(at(next, "/root/steps/1").state).toEqual({ text: "{note.summary}", whole: "{note}", quoted: "About {state.note.summary}." });
    expect((next.output as { path: string }).path).toBe("note");
    const mentions = host.querySelector("[data-mentions]");
    expect(mentions?.textContent).toContain("draft");
    expect(mentions?.textContent).toContain("tally");
    expect(mentions?.textContent, "a step goes by its label, not its path").not.toContain("/root");
    expect(textControl(host, "label").value).toBe("note");
  });
  it("renames an `as` the node writes through renameKey, so its readers follow", async () => {
    const doc: WorkflowDocument = { v: 2, name: "k", root: { node: "chain", steps: [
      { node: "code", label: "seed", code: "s => ({ x: 1 })", as: "seeded" },
      { node: "agent", label: "use", instructions: "Use it.", state: { v: "{seeded}" }, out: "Any", as: "used" },
    ] } };
    const onDoc = vi.fn<Edit>();
    const host = mount(doc, "/root/steps/0", { onDoc });
    await type(textControl(host, "as"), "planted");
    await leave(textControl(host, "as"));
    const expected = renameKey(doc, "/root/steps/0", "planted");
    expect(onDoc.mock.calls).toEqual([[expected.doc, expected]]);
    expect(at(onDoc.mock.calls[0]![0], "/root/steps/1").state).toEqual({ v: "{planted}" });
  });
  it("renames a map's failedAs through renameKey, so a reader of its failed items follows", async () => {
    const doc: WorkflowDocument = { v: 2, name: "k", root: { node: "chain", steps: [
      { node: "map", label: "each", itemsPath: "items", as: "rows", onItemFailure: "collect", failedAs: "failed", body: { node: "code", label: "c", code: "s => s" } },
      { node: "agent", label: "triage", instructions: "Look at what failed.", state: { failures: "{failed}" }, out: "Any", as: "triaged" },
    ] } };
    const onDoc = vi.fn<Edit>();
    const host = mount(doc, "/root/steps/0", { onDoc });
    await type(textControl(host, "failedAs"), "dropped");
    await leave(textControl(host, "failedAs"));
    const expected = renameKey(doc, "/root/steps/0", "dropped", { field: "failedAs" });
    expect(onDoc.mock.calls).toEqual([[expected.doc, expected]]);
    const [next] = onDoc.mock.calls[0]!;
    expect(at(next, "/root/steps/0")).toMatchObject({ as: "rows", failedAs: "dropped" });
    expect(at(next, "/root/steps/1").state).toEqual({ failures: "{dropped}" });
  });
  it("keeps shut the `as` of a node that writes under its label, which would move its key and orphan its readers", async () => {
    // The agent "draft" has no `as`: it writes under its label, and the judge after it reads {draft.summary}.
    expect(at(keyed, "/root/steps/0").as).toBeUndefined();
    expect(at(keyed, "/root/steps/1").state).toMatchObject({ text: "{draft.summary}" });
    const onDoc = vi.fn<Edit>();
    const host = mount(keyed, "/root/steps/0", { onDoc });
    const field = fieldOf(host, "as");
    const control = field.querySelector("input")!;
    expect(field.hasAttribute("data-locked")).toBe(true);
    expect(control.disabled).toBe(true);
    expect(control.placeholder).toBe("draft");
    expect(field.textContent).toContain("Change the step name to rename this result.");
    await type(control, "drafted");
    await leave(control);
    await enter(control);
    expect(onDoc).not.toHaveBeenCalled();
    // Nor does the form's edit write it, asked directly.
    let refused: unknown;
    try { editField(keyed, "/root/steps/0", "as", "drafted"); } catch (error) { refused = error; }
    expect(refused).toBeInstanceOf(EditError);
    expect((refused as EditError).code).toBe("FIELD_INVALID");
  });
  it("renames the `as` of that agent once it has one through renameKey, and its reader follows", async () => {
    const withAs = structuredClone(keyed) as { root: { steps: Record<string, unknown>[] } } & WorkflowDocument;
    withAs.root.steps[0]!.as = "draft";
    const onDoc = vi.fn<Edit>();
    const host = mount(withAs, "/root/steps/0", { onDoc });
    expect(fieldOf(host, "as").hasAttribute("data-locked")).toBe(false);
    await type(textControl(host, "as"), "note");
    await leave(textControl(host, "as"));
    const expected = renameKey(withAs, "/root/steps/0", "note");
    expect(onDoc.mock.calls).toEqual([[expected.doc, expected]]);
    const [next] = onDoc.mock.calls[0]!;
    expect(at(next, "/root/steps/0")).toMatchObject({ label: "draft", as: "note" });
    expect(at(next, "/root/steps/1").state).toMatchObject({ text: "{note.summary}" });
    expect(host.querySelector("[data-mentions]")?.textContent).toMatch(/: tally\.$/);
  });
  it("keeps shut the `as` of a code node with none, which writes a result that is no record under its label", async () => {
    // The code node "tally" has no `as`, and the code after it reads {tally}.
    const doc: WorkflowDocument = { v: 2, name: "k", root: { node: "chain", steps: [
      { node: "code", label: "tally", code: "s => s.items.length" },
      { node: "agent", label: "report", instructions: "Say how many.", state: { n: "{tally}" }, out: "Any", as: "said" },
    ] } };
    const onDoc = vi.fn<Edit>();
    const host = mount(doc, "/root/steps/0", { onDoc });
    const field = fieldOf(host, "as");
    expect(field.hasAttribute("data-locked")).toBe(true);
    expect(field.querySelector("input")!.disabled).toBe(true);
    expect(field.querySelector("input")!.placeholder).toBe("tally");
    expect(field.textContent).toContain("Change the step name to rename this result.");
    await type(field.querySelector("input")!, "counted");
    await leave(field.querySelector("input")!);
    expect(onDoc).not.toHaveBeenCalled();
    expect(() => editField(doc, "/root/steps/0", "as", "counted")).toThrow(EditError);
  });
  it("tells a node that writes under its label from one with an `as` or with no key of its own", () => {
    // Under its label: an agent and a code node with no `as`.
    expect(writesUnderLabel(keyed, "/root/steps/0")).toBe(true);
    expect(writesUnderLabel(allKinds, "/root/steps/0")).toBe(true);
    // With an `as`: an agent, a code node.
    expect(writesUnderLabel(allKinds, "/root/steps/1")).toBe(false);
    expect(writesUnderLabel({ v: 2, name: "k", root: { node: "code", label: "c", code: "s => 1", as: "one" } }, "/root")).toBe(false);
    // No key of its own, which renameKey refuses: a route by value with no `as`, a loop, an escalate, a report, a chain.
    for (const path of ["/root/steps/8", "/root/steps/11", "/root/steps/12", "/root/steps/13", "/root"]) {
      let refused: unknown;
      try { renameKey(allKinds, path, "anything"); } catch (error) { refused = error; }
      expect((refused as EditError).code, path).toBe("FIELD_INVALID");
      expect(writesUnderLabel(allKinds, path), path).toBe(false);
    }
    const host = mount(allKinds, "/root/steps/1");
    expect(fieldOf(host, "as").hasAttribute("data-locked")).toBe(false);
    expect(fieldOf(host, "as").querySelector("input")!.disabled).toBe(false);
  });
  it("adds an `as` to a node with no key of its own through setField", async () => {
    // A route by value with no `as` writes no key; with one it writes the branch it took.
    const onDoc = vi.fn<Edit>();
    const host = mount(allKinds, "/root/steps/8", { onDoc });
    expect(fieldOf(host, "as").hasAttribute("data-locked")).toBe(false);
    await type(textControl(host, "as"), "switched");
    await leave(textControl(host, "as"));
    const expected = setField(allKinds, "/root/steps/8", "as", "switched");
    expect(onDoc.mock.calls).toEqual([[expected.doc, expected]]);
  });
  it("gives an `as` the node's own label through renameKey, which takes it", async () => {
    // The agent "research" writes under "notes"; its key may take its own label, which no other node holds.
    const onDoc = vi.fn<Edit>();
    const host = mount(allKinds, "/root/steps/1", { onDoc });
    await type(textControl(host, "as"), "research");
    await leave(textControl(host, "as"));
    expect(errorOf(host, "as")).toBeNull();
    const expected = renameKey(allKinds, "/root/steps/1", "research");
    expect(onDoc.mock.calls).toEqual([[expected.doc, expected]]);
    const [next] = onDoc.mock.calls[0]!;
    expect(at(next, "/root/steps/1")).toMatchObject({ label: "research", as: "research" });
    expect(writesUnderLabel(next, "/root/steps/1")).toBe(false);
  });
});

describe("NodeForm, what it refuses", () => {
  it("shows an EditError's message on its field and hands on no document: a required field emptied", async () => {
    const onDoc = vi.fn<Edit>();
    const host = mount(allKinds, "/root/steps/1", { onDoc });
    await type(textControl(host, "instructions"), "");
    await leave(textControl(host, "instructions"));
    expect(onDoc).not.toHaveBeenCalled();
    expect(errorOf(host, "instructions")).toContain('needs "instructions"');
    expect(textControl(host, "instructions").getAttribute("aria-invalid")).toBe("true");
    expect(textControl(host, "instructions").value).toBe("");
  });
  it("takes no optional label to clear: a kind with a label requires it, and a chain has none", () => {
    for (const node of [...WORKFLOW_NODE_KINDS.map((kind) => ({ node: kind })), { node: "route", valuePath: "x" }]) {
      if (editableFields(node).includes("label")) expect(requiredFields(node), node.node).toContain("label");
    }
    expect(editableFields({ node: "chain" })).not.toContain("label");
  });
  it("refuses a required label cleared, with the rename's own words", async () => {
    const onDoc = vi.fn<Edit>();
    const host = mount(allKinds, "/root/steps/1", { onDoc });
    await type(textControl(host, "label"), "");
    await leave(textControl(host, "label"));
    let refused = "";
    try { rename(allKinds, "/root/steps/1", ""); } catch (error) { refused = (error as EditError).message; }
    expect(refused).not.toBe("");
    expect(errorOf(host, "label")).toBe(refused);
    expect(onDoc).not.toHaveBeenCalled();
  });
  it("shows a rename's refusal on the label: a name another node holds", async () => {
    const onDoc = vi.fn<Edit>();
    const host = mount(keyed, "/root/steps/0", { onDoc });
    await type(textControl(host, "label"), "check");
    await enter(textControl(host, "label"));
    expect(onDoc).not.toHaveBeenCalled();
    expect(errorOf(host, "label")).toContain('/root/steps/1 is labelled "check"');
    expect(textControl(host, "label").value).toBe("check");
  });
  it("refuses text that is not JSON in a JSON field, there, and keeps what was typed", async () => {
    const onDoc = vi.fn<Edit>();
    const host = mount(allKinds, "/root/steps/4", { onDoc });
    await type(textControl(host, "metadata"), '{ "owner": ');
    await leave(textControl(host, "metadata"));
    expect(onDoc).not.toHaveBeenCalled();
    expect(errorOf(host, "metadata")).toMatch(/^Not JSON/);
    expect(textControl(host, "metadata").value).toBe('{ "owner": ');
    expect(textControl(host, "metadata").getAttribute("aria-invalid")).toBe("true");
    await type(textControl(host, "metadata"), "[1, 2]");
    await leave(textControl(host, "metadata"));
    expect(onDoc).not.toHaveBeenCalled();
    expect(errorOf(host, "metadata")).toBe("Metadata takes a JSON object.");
  });
  it("refuses a number its schema does not take, there", async () => {
    const onDoc = vi.fn<Edit>();
    const host = mount(allKinds, "/root/steps/1", { onDoc });
    await type(textControl(host, "max_turns"), "2.5");
    await leave(textControl(host, "max_turns"));
    expect(errorOf(host, "max_turns")).toBe("Max turns takes a whole number.");
    await type(textControl(host, "max_turns"), "0");
    await leave(textControl(host, "max_turns"));
    expect(errorOf(host, "max_turns")).toBe("Max turns takes a number of at least 1.");
    // Text half way to a number is refused, never read as an emptied field that removes it.
    await type(textControl(host, "budget_usd"), "1e");
    await leave(textControl(host, "budget_usd"));
    expect(errorOf(host, "budget_usd")).toBe("Budget (USD) takes a number.");
    expect(textControl(host, "budget_usd").value).toBe("1e");
    expect(onDoc).not.toHaveBeenCalled();
  });
});

describe("NodeForm, while a field is typed in", () => {
  it("asks the edits nothing more as each key is typed: whether the node writes under its label is asked once per document", async () => {
    const host = mount(allKinds, "/root/steps/0");
    expect(fieldOf(host, "as").hasAttribute("data-locked")).toBe(true);
    vi.mocked(renameKey).mockClear();
    for (const text of ["s", "s =>", "s => ({})"]) await type(textControl(host, "code"), text);
    expect(vi.mocked(renameKey)).not.toHaveBeenCalled();
  });
});

// What the host hands on of the server's GET /v2/capabilities answer, as serve lists it: its model tiers, its tools, the
// tools a workflow's model node may name, and the providers a decision node runs on.
const capabilities: NonNullable<NodeFormOptions["capabilities"]> = {
  models: { fast: "acme/small-1", default: "acme/mid-2", strong: "acme/large-3" },
  tools: [
    { name: "read", available: true, summary: "Read a file.", calls: false },
    { name: "web_fetch", available: true, summary: "Fetch a page.", blurb: "Reads a web page.", calls: true },
    { name: "browser", available: false, reason: "Needs BROWSERBASE_API_KEY.", summary: "Drive a browser.", calls: false },
    { name: "llm", available: true, summary: "Ask a model.", calls: true },
    { name: "pdf_pages", available: false, reason: "Needs pdftoppm.", summary: "Draw a PDF's pages.", calls: true },
    { name: "tools_search", available: true, summary: "Search the run's tools.", calls: true, meta: true },
  ],
  workflows: {
    node_tools: ["read", "web_fetch", "browser"],
    decisions: { providers: [{ id: "jev", available: true }, { id: "parallel", available: false, reason: "Needs PARALLEL_API_KEY." }, { id: "openrouter", available: true, note: "Answers through OpenRouter." }] },
  },
};

describe("NodeForm, choices from the server", () => {
  it("takes the console's own Capabilities, GET /v2/capabilities' answer, as it is", () => {
    expectTypeOf<Capabilities>().toExtend<NonNullable<NodeFormOptions["capabilities"]>>();
  });
  const DECISIONS = ["/root/steps/4", "/root/steps/5", "/root/steps/6", "/root/steps/7"];
  it("offers each decision node's provider among the server's decision providers, one that does not run here shut with its reason", async () => {
    for (const path of DECISIONS) {
      const host = mount(allKinds, path, { options: { capabilities } });
      expect(fieldOf(host, "provider").getAttribute("data-choice"), path).toBe("one");
      const options = await optionsOf(picker(fieldOf(host, "provider"), "Provider")!);
      expect(options.map((option) => [option.value, option.disabled]), path).toEqual([["", false], ["jev", false], ["parallel", true], ["openrouter", false]]);
      expect(options.find((option) => option.value === "parallel")!.text).toContain("Needs PARALLEL_API_KEY.");
      expect(options.find((option) => option.value === "openrouter")!.text).toContain("Answers through OpenRouter.");
      drop(host);
    }
    expect(shownFields(mount(allKinds, "/root/steps/8", { options: { capabilities } }))).not.toContain("provider");
  });
  it("writes the provider picked through setField, and Not set removes it", async () => {
    const onDoc = vi.fn<Edit>();
    const host = mount(allKinds, "/root/steps/4", { onDoc, options: { capabilities } });
    await pick(picker(fieldOf(host, "provider"), "Provider")!, "openrouter");
    const picked = setField(allKinds, "/root/steps/4", "provider", "openrouter");
    expect(onDoc.mock.calls[0]).toEqual([picked.doc, picked]);
    await pick(picker(fieldOf(host, "provider"), "Provider")!, "");
    const removed = setField(picked.doc, "/root/steps/4", "provider", undefined);
    expect(onDoc.mock.calls[1]).toEqual([removed.doc, removed]);
  });
  it("keeps a provider the document names and the server does not list, or does not run, picked and open", async () => {
    for (const named of ["acme", "parallel"]) {
      const doc = setField(allKinds, "/root/steps/4", "provider", named).doc;
      const host = mount(doc, "/root/steps/4", { options: { capabilities } });
      const provider = picker(fieldOf(host, "provider"), "Provider")!;
      expect(provider.getAttribute("data-value"), named).toBe(named);
      expect((await optionsOf(provider)).find((option) => option.value === named), named).toMatchObject({ disabled: false });
      drop(host);
    }
  });
  it("names the model each tier of a model node runs on here", async () => {
    const host = mount(allKinds, "/root/steps/1", { options: { capabilities } });
    const options = await optionsOf(picker(fieldOf(host, "tier"), "Tier")!);
    expect(options.map((option) => option.value)).toEqual(["", "fast", "default", "strong"]);
    expect(options.find((option) => option.value === "fast")!.text).toContain("acme/small-1");
    expect(options.find((option) => option.value === "strong")!.text).toContain("acme/large-3");
  });
  /** A tools field's boxes: each one's tool, whether it is ticked or shut, and its words. */
  const boxesOf = (host: Element) => [...fieldOf(host, "tools").querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
    .map((box) => ({ value: box.value, checked: box.checked, disabled: box.disabled, text: box.closest("label")?.textContent ?? "" }));
  const tick = async (host: Element, tool: string) => { await act(async () => { fieldOf(host, "tools").querySelector<HTMLInputElement>(`input[value="${tool}"]`)!.click(); }); };
  it("offers a model node's tools among those the server lets a node name, one that does not run here shut with its reason", () => {
    for (const path of ["/root/steps/1", "/root/steps/2", "/root/steps/3", "/root/steps/13"]) {
      const host = mount(allKinds, path, { options: { capabilities } });
      expect(fieldOf(host, "tools").getAttribute("data-choice"), path).toBe("many");
      // Left out, a node's tools are none: the server's runner gives a model node only the tools it names. So nothing
      // shows ticked, and no box stands for the field left out.
      expect(fieldOf(host, "tools").querySelector("[data-unset]"), path).toBeNull();
      const boxes = boxesOf(host);
      expect(boxes.map((box) => [box.value, box.checked, box.disabled]), path).toEqual([["read", false, false], ["web_fetch", false, false], ["browser", false, true]]);
      expect(fieldOf(host, "tools").textContent).toContain("None ticked: the node runs without tools.");
      expect(boxes[1]!.text).toContain("Reads a web page.");
      expect(boxes[0]!.text).toContain("Read a file.");
      expect(boxes[2]!.text).toContain("Needs BROWSERBASE_API_KEY.");
      drop(host);
    }
  });
  it("writes the tools ticked and no other, none ticked as an empty list", async () => {
    const onDoc = vi.fn<Edit>();
    const path = "/root/steps/1";
    const host = mount(allKinds, path, { onDoc, options: { capabilities } });
    await tick(host, "web_fetch");
    const one = setField(allKinds, path, "tools", ["web_fetch"]);
    expect(onDoc.mock.calls[0]).toEqual([one.doc, one]);
    await tick(host, "web_fetch");
    const none = setField(one.doc, path, "tools", []);
    expect(onDoc.mock.calls[1]).toEqual([none.doc, none]);
    expect(fieldOf(host, "tools").textContent).toContain("None ticked: the node runs without tools.");
    await tick(host, "read");
    await tick(host, "web_fetch");
    await tick(host, "read");
    // Each write names what is ticked then, in the order ticked: never a tool nobody ticked.
    expect(onDoc.mock.calls.map(([doc]) => at(doc, path).tools)).toEqual([["web_fetch"], [], ["read"], ["read", "web_fetch"], ["web_fetch"]]);
  });
  it("keeps a tool the node names that the server does not list, or does not run, ticked and open", async () => {
    const onDoc = vi.fn<Edit>();
    const path = "/root/steps/1";
    const doc = setField(allKinds, path, "tools", ["browser", "mystery"]).doc;
    const host = mount(doc, path, { onDoc, options: { capabilities } });
    expect(boxesOf(host).map((box) => [box.value, box.checked, box.disabled])).toEqual([["read", false, false], ["web_fetch", false, false], ["browser", true, false], ["mystery", true, false]]);
    await tick(host, "mystery");
    const expected = setField(doc, path, "tools", ["browser"]);
    expect(onDoc.mock.calls[0]).toEqual([expected.doc, expected]);
  });
  it("offers a call node's tool among those the server's call nodes call, keeping the one it names", async () => {
    const onDoc = vi.fn<Edit>();
    const path = "/root/steps/9/branches/0";
    const host = mount(allKinds, path, { onDoc, options: { capabilities } });
    expect(fieldOf(host, "tool").getAttribute("data-choice")).toBe("one");
    const tool = picker(fieldOf(host, "tool"), "Tool")!;
    expect(tool.getAttribute("data-value")).toBe("lookup");
    const options = await optionsOf(tool);
    expect(options.map((option) => [option.value, option.disabled])).toEqual([["", false], ["web_fetch", false], ["llm", false], ["pdf_pages", true], ["lookup", false], ["*", false]]);
    expect(options.find((option) => option.value === "pdf_pages")!.text).toContain("Needs pdftoppm.");
    await pick(tool, "llm");
    const expected = setField(allKinds, path, "tool", "llm");
    expect(onDoc.mock.calls[0]).toEqual([expected.doc, expected]);
  });
  it("lets a call node name a tool the server does not list, as the agent editor's Custom model does", async () => {
    const onDoc = vi.fn<Edit>();
    const path = "/root/steps/9/branches/0";
    const host = mount(allKinds, path, { onDoc, options: { capabilities } });
    expect(fieldOf(host, "tool").querySelector("input")).toBeNull();
    await pick(picker(fieldOf(host, "tool"), "Tool")!, "*");
    const own = fieldOf(host, "tool").querySelector<HTMLInputElement>("input")!;
    expect(own.value).toBe("lookup");
    await type(own, "mcp:crm/find");
    await enter(own);
    const expected = setField(allKinds, path, "tool", "mcp:crm/find");
    expect(onDoc.mock.calls[0]).toEqual([expected.doc, expected]);
    expect(picker(fieldOf(host, "tool"), "Tool")!.getAttribute("data-value")).toBe("mcp:crm/find");
  });
  it("offers a map's items path among the input's lists once Wrap in map leaves it empty, with another path typed", async () => {
    const wrapped = wrap(allKinds, ["/root/steps/0"], "map").doc;
    expect(at(wrapped, "/root/steps/0").itemsPath).toBe("");
    const onDoc = vi.fn<Edit>();
    const host = mount(wrapped, "/root/steps/0", { onDoc });
    expect(fieldOf(host, "itemsPath").getAttribute("data-choice")).toBe("one");
    const items = picker(fieldOf(host, "itemsPath"), "Items path")!;
    expect(wordsOf(items)).toBe("Pick one");
    const options = await optionsOf(items);
    expect(options.map((option) => option.value)).toEqual(["items", "*"]);
    expect(options[0]!.text).toContain("A list of the workflow's input");
    await pick(items, "items");
    const expected = setField(wrapped, "/root/steps/0", "itemsPath", "items");
    expect(onDoc.mock.calls).toEqual([[expected.doc, expected]]);
    drop(host);
    // An input list whose name no path can name (a `.` reads a key inside another; `*` is the typed choice's) is not
    // offered; any other name is, read as the key it is.
    const odd = setSchema(wrapped, "In", { type: "object", properties: { items: { type: "array" }, "document.pages": { type: "array" }, "*": { type: "array" }, "source files": { type: "array" }, "document-pages": { type: "array" }, "": { type: "array" }, "  ": { type: "array" } } }).doc;
    const oddHost = mount(odd, "/root/steps/0");
    expect((await optionsOf(picker(fieldOf(oddHost, "itemsPath"), "Items path")!)).map((option) => option.value)).toEqual(["items", "source files", "document-pages", "*"]);
    drop(oddHost);
    // A path off the list is kept, picked, saying so; another is typed under its own choice.
    const off = mount(setField(allKinds, "/root/steps/5", "itemsPath", "nowhere").doc, "/root/steps/5", { onDoc });
    const kept = picker(fieldOf(off, "itemsPath"), "Items path")!;
    expect(kept.getAttribute("data-value")).toBe("nowhere");
    expect((await optionsOf(kept)).find((option) => option.value === "nowhere")?.text).toContain("Not a list of the workflow's input.");
    await pick(kept, "*");
    await type(labelled(off, "Items path, typed") as HTMLInputElement, "item.pages");
    await enter(labelled(off, "Items path, typed")!);
    expect(at(onDoc.mock.calls.at(-1)![0], "/root/steps/5").itemsPath).toBe("item.pages");
  });
  it("draws a tool call's args as a field for each argument its tool's input schema lists, each picked or typed", async () => {
    const PAGES_IN = { type: "object", required: ["path"], properties: { path: { type: "string", description: "The document." }, maxPages: { type: "integer", minimum: 1, maximum: 50, default: 3 }, dpi: { type: "integer", minimum: 36, maximum: 300 } } };
    const served = { ...capabilities, tools: [...capabilities.tools!.map((tool) => tool.name === "pdf_pages" ? { ...tool, input_schema: PAGES_IN } : tool)] };
    const CALL = "/root/steps/9/branches/0";
    const doc = setField(setField(allKinds, CALL, "tool", "pdf_pages").doc, CALL, "args", undefined).doc;
    const onDoc = vi.fn<Edit>();
    const host = mount(doc, CALL, { onDoc, options: { capabilities: served } });
    const args = fieldOf(host, "args");
    expect([args.getAttribute("data-choice"), args.querySelector("textarea")]).toEqual(["args", null]);
    expect([...args.querySelectorAll("[data-arg]")].map((row) => row.getAttribute("data-arg"))).toEqual(["path", "maxPages", "dpi"]);
    expect(args.querySelector('[data-arg="maxPages"]')!.textContent).toContain("From 1 to 50. Default 3.");
    const path = picker(args, "path argument")!;
    expect(wordsOf(path)).toBe("Pick one");
    expect((await optionsOf(path)).map((option) => option.value)).toEqual(expect.arrayContaining(["{topic}", "{items}", "*"]));
    await pick(path, "{topic}");
    let next = setField(doc, CALL, "args", { path: "{topic}" });
    expect(onDoc.mock.calls.at(-1)).toEqual([next.doc, next]);
    await pick(picker(fieldOf(host, "args"), "maxPages argument")!, "*");
    await type(labelled(host, "maxPages argument, typed") as HTMLInputElement, "1");
    await enter(labelled(host, "maxPages argument, typed")!);
    next = setField(next.doc, CALL, "args", { path: "{topic}", maxPages: 1 });
    expect(onDoc.mock.calls.at(-1)).toEqual([next.doc, next]);
    // A number out of the tool's bounds is refused there, and nothing is written.
    await pick(picker(fieldOf(host, "args"), "dpi argument")!, "*");
    await type(labelled(host, "dpi argument, typed") as HTMLInputElement, "500");
    await enter(labelled(host, "dpi argument, typed")!);
    expect(errorOf(host, "args")).toBe("dpi takes a number of at most 300.");
    expect(onDoc).toHaveBeenCalledTimes(2);
    drop(host);
    // Args the schema does not describe, and a tool that serves no input schema, keep the JSON box.
    const odd = mount(setField(doc, CALL, "args", { path: "a.pdf", other: 1 }).doc, CALL, { options: { capabilities: served } });
    expect(fieldOf(odd, "args").querySelector("textarea")).toBeTruthy();
    drop(odd);
    expect(fieldOf(mount(allKinds, CALL, { options: { capabilities: served } }), "args").querySelector("textarea")).toBeTruthy();
  });
  it("takes a list or an object an app's tool needs, typed as JSON and drawn again, and refuses one that is not", async () => {
    const LABELS_IN = { type: "object", required: ["labels"], properties: { labels: { type: "array", items: { type: "string" } }, extra: { type: "object" }, cc: { title: "Copy to", anyOf: [{ type: "array" }, { type: "null" }] } } };
    const served = { ...capabilities, tools: capabilities.tools!.map((tool) => tool.name === "pdf_pages" ? { ...tool, input_schema: LABELS_IN } : tool) };
    const CALL = "/root/steps/9/branches/0";
    const doc = setField(setField(allKinds, CALL, "tool", "pdf_pages").doc, CALL, "args", undefined).doc;
    const onDoc = vi.fn<Edit>();
    const host = mount(doc, CALL, { onDoc, options: { capabilities: served } });
    const typed = async (name: string, text: string) => {
      await pick(picker(fieldOf(host, "args"), `${name} argument`)!, "*");
      await type(labelled(host, `${name} argument, typed`) as HTMLInputElement, text);
      await enter(labelled(host, `${name} argument, typed`)!);
    };
    await typed("labels", "INBOX");
    expect(errorOf(host, "args")).toBe("labels takes a JSON array.");
    expect(onDoc).not.toHaveBeenCalled();
    await typed("labels", '["INBOX", "{topic}"]');
    await typed("extra", '{"kind": "{topic}"}');
    // An argument the schema titles is asked for by its title, and written by its name.
    await typed("Copy to", '["a@example.com"]');
    const next = setField(doc, CALL, "args", { labels: ["INBOX", "{topic}"], extra: { kind: "{topic}" }, cc: ["a@example.com"] }).doc;
    expect(onDoc.mock.calls.at(-1)![0]).toEqual(next);
    await typed("extra", '{"kind": ');
    expect(errorOf(host, "args")).toBe("extra takes a JSON object.");
    drop(host);
    // Null is a value of its own where the schema allows it, apart from an argument not set.
    const onNull = vi.fn<Edit>();
    const nulls = mount(next, CALL, { onDoc: onNull, options: { capabilities: served } });
    await type(labelled(nulls, "Copy to argument, typed") as HTMLInputElement, "null");
    await enter(labelled(nulls, "Copy to argument, typed")!);
    expect(errorOf(nulls, "args")).toBeNull();
    const unset = onNull.mock.calls.at(-1)![0];
    expect(unset).toEqual(setField(next, CALL, "args", { labels: ["INBOX", "{topic}"], extra: { kind: "{topic}" }, cc: null }).doc);
    await type(labelled(nulls, "labels argument, typed") as HTMLInputElement, "null");
    await enter(labelled(nulls, "labels argument, typed")!);
    expect(errorOf(nulls, "args")).toBe("labels takes a JSON array.");
    drop(nulls);
    const drawn = mount(unset, CALL, { options: { capabilities: served } });
    expect((labelled(drawn, "Copy to argument, typed") as HTMLInputElement).value).toBe("null");
    drop(drawn);
    const again = mount(next, CALL, { options: { capabilities: served } });
    expect(fieldOf(again, "args").getAttribute("data-choice")).toBe("args");
    expect((labelled(again, "labels argument, typed") as HTMLInputElement).value).toBe('["INBOX","{topic}"]');
  });
  it("keeps text as text where an argument takes a list too, and types the list as JSON", async () => {
    const TO_IN = { type: "object", properties: { to: { anyOf: [{ type: "string" }, { type: "array" }] }, note: { type: "string" } } };
    const served = { ...capabilities, tools: capabilities.tools!.map((tool) => tool.name === "pdf_pages" ? { ...tool, input_schema: TO_IN } : tool) };
    const CALL = "/root/steps/9/branches/0";
    let doc = setField(setField(allKinds, CALL, "tool", "pdf_pages").doc, CALL, "args", undefined).doc;
    const argsNow = () => at(doc, CALL).args;
    const step = async (act: (host: HTMLElement, onDoc: ReturnType<typeof vi.fn>) => Promise<void>) => {
      const onDoc = vi.fn<Edit>();
      const host = mount(doc, CALL, { onDoc, options: { capabilities: served } });
      await act(host, onDoc);
      doc = onDoc.mock.calls.at(-1)?.[0] ?? doc;
      const said = errorOf(host, "args");
      drop(host);
      return said;
    };
    const write = (choice: string, label: string, text: string) => step(async (host) => {
      await pick(picker(fieldOf(host, "args"), "to argument")!, choice);
      await type(labelled(host, label) as HTMLInputElement, text);
      await enter(labelled(host, label)!);
    });
    await write("*", "to argument, typed", '["a"]');
    expect(argsNow()).toEqual({ to: '["a"]' });
    // The text drawn again is the text's, and JSON is a choice that reads it as the list it holds.
    await step(async (host) => {
      expect((labelled(host, "to argument, typed") as HTMLInputElement).value).toBe('["a"]');
      await pick(picker(fieldOf(host, "args"), "to argument")!, "#");
    });
    expect(argsNow()).toEqual({ to: ["a"] });
    await write("#", "to argument, JSON", '["a", "b"]');
    expect(argsNow()).toEqual({ to: ["a", "b"] });
    expect(await write("#", "to argument, JSON", "a and b")).toBe("to takes a JSON array.");
    expect(argsNow()).toEqual({ to: ["a", "b"] });
    // Text that is no JSON stays drawn under JSON, for it is what the step still sends.
    await write("*", "to argument, typed", "alice");
    await step(async (host) => {
      await pick(picker(fieldOf(host, "args"), "to argument")!, "#");
      expect((labelled(host, "to argument, JSON") as HTMLInputElement).value).toBe("alice");
    });
    expect(argsNow()).toEqual({ to: "alice" });
    // An argument of text alone has no such choice.
    await step(async (host) => {
      const values = async (name: string) => (await optionsOf(picker(fieldOf(host, "args"), `${name} argument`)!)).map((option) => option.value);
      expect([(await values("to")).includes("#"), (await values("note")).includes("#")]).toEqual([true, false]);
    });
  });
  it("keeps what was refused as JSON when it is chosen as text, and starts another tool's arguments afresh", async () => {
    const EITHER = { type: "object", properties: { to: { anyOf: [{ type: "string" }, { type: "array" }] } } };
    const TEXT = { type: "object", properties: { to: { type: "string" } } };
    const tools = [{ ...capabilities.tools!.find((tool) => tool.name === "pdf_pages")!, input_schema: EITHER }, { ...capabilities.tools!.find((tool) => tool.name === "web_fetch")!, input_schema: TEXT }];
    const CALL = "/root/steps/9/branches/0";
    const doc = setField(setField(allKinds, CALL, "tool", "pdf_pages").doc, CALL, "args", undefined).doc;
    const onDoc = vi.fn<Edit>();
    const host = mount(doc, CALL, { onDoc, options: { capabilities: { ...capabilities, tools } } });
    const refuse = async () => {
      await pick(picker(fieldOf(host, "args"), "to argument")!, "#");
      await type(labelled(host, "to argument, JSON") as HTMLInputElement, '["a", ');
      await enter(labelled(host, "to argument, JSON")!);
      expect(errorOf(host, "args")).toBe("to takes a JSON array.");
    };
    await refuse();
    await pick(picker(fieldOf(host, "args"), "to argument")!, "*");
    expect((labelled(host, "to argument, typed") as HTMLInputElement).value).toBe('["a", ');
    expect(errorOf(host, "args")).toBeFalsy();
    expect(at(onDoc.mock.calls.at(-1)![0], CALL).args).toEqual({ to: '["a", ' });
    await pick(picker(fieldOf(host, "args"), "to argument")!, "");
    await refuse();
    await pick(picker(fieldOf(host, "tool"), "Tool")!, "web_fetch");
    expect(errorOf(host, "args")).toBeFalsy();
    expect(labelled(host, "to argument, JSON")).toBeNull();
    await pick(picker(fieldOf(host, "args"), "to argument")!, "*");
    await type(labelled(host, "to argument, typed") as HTMLInputElement, "alice");
    await enter(labelled(host, "to argument, typed")!);
    expect(at(onDoc.mock.calls.at(-1)![0], CALL).args).toEqual({ to: "alice" });
  });
  it("draws an argument whose schema gives no type or bound a form can read, as one that takes anything", async () => {
    const ODD_IN = { type: "object", properties: { free: { type: null, minimum: null }, mixed: { type: [null, "integer"] }, either: { anyOf: [{ type: null }, { type: "array" }] } } };
    const served = { ...capabilities, tools: capabilities.tools!.map((tool) => tool.name === "pdf_pages" ? { ...tool, input_schema: ODD_IN } : tool) };
    const CALL = "/root/steps/9/branches/0";
    const doc = setField(setField(allKinds, CALL, "tool", "pdf_pages").doc, CALL, "args", { free: "x", mixed: 2, either: "y" }).doc;
    const onDoc = vi.fn<Edit>();
    const host = mount(doc, CALL, { onDoc, options: { capabilities: served } });
    expect(["free", "mixed", "either"].map((name) => (labelled(host, `${name} argument, typed`) as HTMLInputElement).value)).toEqual(["x", "2", "y"]);
    expect(fieldOf(host, "args").textContent).not.toContain("null");
    await pick(picker(fieldOf(host, "args"), "free argument")!, "#");
    // A number no save can keep is no value, on its own or in a list.
    for (const large of ["1e400", "[1, -1e400]"]) {
      await type(labelled(host, "free argument, JSON") as HTMLInputElement, large);
      await enter(labelled(host, "free argument, JSON")!);
      expect(errorOf(host, "args")).toBe("Write free as JSON or remove it.");
    }
    expect(onDoc).not.toHaveBeenCalled();
    await type(labelled(host, "free argument, JSON") as HTMLInputElement, "-1");
    await enter(labelled(host, "free argument, JSON")!);
    expect(at(onDoc.mock.calls.at(-1)![0], CALL).args).toEqual({ free: -1, mixed: 2, either: "y" });
  });
  it("holds a number to its argument's type and bounds however it is given, and an argument of null alone to null", async () => {
    const COUNT_IN = { type: "object", properties: { count: { type: ["string", "integer"], minimum: 1, maximum: 9 }, none: { type: "null" } } };
    const served = { ...capabilities, tools: capabilities.tools!.map((tool) => tool.name === "pdf_pages" ? { ...tool, input_schema: COUNT_IN } : tool) };
    const CALL = "/root/steps/9/branches/0";
    const doc = setField(setField(allKinds, CALL, "tool", "pdf_pages").doc, CALL, "args", { count: "0" }).doc;
    const onDoc = vi.fn<Edit>();
    const host = mount(doc, CALL, { onDoc, options: { capabilities: served } });
    const write = async (label: string, text: string) => {
      await type(labelled(host, label) as HTMLInputElement, text);
      await enter(labelled(host, label)!);
      return errorOf(host, "args");
    };
    // A text of 0 is no count the argument takes, so choosing JSON leaves it the text it is.
    await pick(picker(fieldOf(host, "args"), "count argument")!, "#");
    expect(onDoc).not.toHaveBeenCalled();
    expect((labelled(host, "count argument, JSON") as HTMLInputElement).value).toBe("0");
    const said = [await write("count argument, JSON", "-1"), await write("count argument, JSON", "10"), await write("count argument, JSON", "1.5")];
    expect(said).toEqual(["count takes a number of at least 1.", "count takes a number of at most 9.", "count takes a whole number."]);
    expect(onDoc).not.toHaveBeenCalled();
    expect(await write("count argument, JSON", "3")).toBeNull();
    expect(at(onDoc.mock.calls.at(-1)![0], CALL).args).toEqual({ count: 3 });
    await pick(picker(fieldOf(host, "args"), "none argument")!, "*");
    expect(await write("none argument, typed", "nothing")).not.toBeNull();
    expect(await write("none argument, typed", "null")).toBeNull();
    expect(at(onDoc.mock.calls.at(-1)![0], CALL).args).toEqual({ count: 3, none: null });
  });
  it("saves a typed path argument on Enter, a stray trailing line break dropped: never `inputs/x.pdf\\n`", async () => {
    const PAGES_IN = { type: "object", required: ["path"], properties: { path: { type: "string", description: "The document." } } };
    const served = { ...capabilities, tools: capabilities.tools!.map((tool) => tool.name === "pdf_pages" ? { ...tool, input_schema: PAGES_IN } : tool) };
    const CALL = "/root/steps/9/branches/0";
    const doc = setField(setField(allKinds, CALL, "tool", "pdf_pages").doc, CALL, "args", undefined).doc;
    const onDoc = vi.fn<Edit>();
    const host = mount(doc, CALL, { onDoc, options: { capabilities: served } });
    await pick(picker(fieldOf(host, "args"), "path argument")!, "*");
    const path = labelled(host, "path argument, typed") as HTMLTextAreaElement;
    // A line break that got in (a paste, a Shift+Enter) before Enter.
    await type(path, "inputs/x.pdf\n");
    // An input method's Enter confirms a word: it neither saves nor loses its default.
    const composing = await keyDown(path, { key: "Enter", isComposing: true });
    expect(composing.defaultPrevented, "an input method's Enter is its own").toBe(false);
    expect(onDoc).not.toHaveBeenCalled();
    const pressed = await keyDown(path, { key: "Enter" });
    expect(pressed.defaultPrevented, "Enter writes no line break").toBe(true);
    const next = setField(doc, CALL, "args", { path: "inputs/x.pdf" });
    expect(onDoc.mock.calls).toEqual([[next.doc, next]]);
  });
  it("keeps a typed text argument's line breaks: Shift+Enter breaks the line in an llm prompt, and Enter saves it whole", async () => {
    const LLM_IN = { type: "object", required: ["prompt"], properties: { prompt: { type: "string", pattern: "\\S" }, maxTokens: { type: "integer", minimum: 1 } } };
    const served = { ...capabilities, tools: capabilities.tools!.map((tool) => tool.name === "llm" ? { ...tool, input_schema: LLM_IN } : tool) };
    const CALL = "/root/steps/9/branches/0";
    const doc = setField(setField(allKinds, CALL, "tool", "llm").doc, CALL, "args", { prompt: "First line.\nSecond line." }).doc;
    const onDoc = vi.fn<Edit>();
    const host = mount(doc, CALL, { onDoc, options: { capabilities: served } });
    const prompt = labelled(host, "prompt argument, typed") as HTMLTextAreaElement;
    expect([prompt.tagName, prompt.value]).toEqual(["TEXTAREA", "First line.\nSecond line."]);
    await type(prompt, "First line.\nSecond line.\n");
    const shifted = await keyDown(prompt, { key: "Enter", shiftKey: true });
    expect(shifted.defaultPrevented, "Shift+Enter breaks the line").toBe(false);
    expect(onDoc).not.toHaveBeenCalled();
    await type(prompt, "First line.\nSecond line.\nThird line.");
    await enter(prompt);
    const next = setField(doc, CALL, "args", { prompt: "First line.\nSecond line.\nThird line." });
    expect(onDoc.mock.calls).toEqual([[next.doc, next]]);
    // A number stays one line, written on Enter.
    await pick(picker(fieldOf(host, "args"), "maxTokens argument")!, "*");
    expect((labelled(host, "maxTokens argument, typed") as HTMLElement).tagName).toBe("INPUT");
  });
  it("keeps the plain field where the server offers nothing to choose", () => {
    const none: NonNullable<NodeFormOptions["capabilities"]> = { tools: [{ name: "read", available: true, calls: false }], workflows: { node_tools: [], decisions: { providers: [] } } };
    for (const [path, name] of [["/root/steps/4", "provider"], ["/root/steps/1", "tools"], ["/root/steps/9/branches/0", "tool"]] as const) {
      const host = mount(allKinds, path, { options: { capabilities: none } });
      expect(fieldOf(host, name).hasAttribute("data-choice"), name).toBe(false);
      expect(fieldOf(host, name).querySelector("input, textarea"), name).toBeTruthy();
      drop(host);
    }
  });
  // A server whose providers list the models a decision node may name: Jev's and Parallel's here, OpenRouter's catalog
  // not read yet.
  const modelled: NonNullable<NodeFormOptions["capabilities"]> = {
    ...capabilities,
    workflows: {
      ...capabilities.workflows,
      decisions: { providers: [
        { id: "jev", available: true, models: ["jev-latest", "jev-2026-10", "jev-preview"] },
        { id: "parallel", available: true, models: ["parallel-fast"] },
        { id: "openrouter", available: true },
      ] },
    },
  };
  const withProvider = (provider: string | undefined, model?: string) => {
    const named = setField(allKinds, "/root/steps/4", "provider", provider).doc;
    return model === undefined ? named : setField(named, "/root/steps/4", "model", model).doc;
  };
  const modelPicker = (host: Element) => picker(fieldOf(host, "model"), "Model")!;
  it("offers a decision node's model among those its provider lists, Jev's when it names none, with another model typed", async () => {
    for (const path of DECISIONS) {
      const host = mount(allKinds, path, { options: { capabilities: modelled } });
      expect(fieldOf(host, "model").getAttribute("data-choice"), path).toBe("one");
      expect((await optionsOf(modelPicker(host))).map((option) => option.value), path).toEqual(["", "jev-latest", "jev-2026-10", "jev-preview", "*"]);
      drop(host);
    }
  });
  it("offers Parallel's models alone, its list being the only models it takes, and keeps one off it with a note", async () => {
    const host = mount(withProvider("parallel"), "/root/steps/4", { options: { capabilities: modelled } });
    expect((await optionsOf(modelPicker(host))).map((option) => option.value)).toEqual(["", "parallel-fast"]);
    drop(host);
    const off = mount(withProvider("parallel", "parallel-ultra"), "/root/steps/4", { options: { capabilities: modelled } });
    expect(modelPicker(off).getAttribute("data-value")).toBe("parallel-ultra");
    const options = await optionsOf(modelPicker(off));
    expect(options.map((option) => [option.value, option.disabled])).toEqual([["", false], ["parallel-fast", false], ["parallel-ultra", false]]);
    expect(options.find((option) => option.value === "parallel-ultra")!.text).toContain("Not a model parallel takes.");
  });
  it("takes the server's word on which lists are closed: a Jev list it says is closed keeps one off it, a Parallel list it says is open lets one be typed", async () => {
    const said: NonNullable<NodeFormOptions["capabilities"]> = { ...modelled, workflows: { ...modelled.workflows, decisions: { providers: [
      { id: "jev", available: true, models: ["jev-latest"], closed: true },
      { id: "parallel", available: true, models: ["parallel-fast"], closed: false },
    ] } } };
    const jev = mount(allKinds, "/root/steps/4", { options: { capabilities: said } });
    expect((await optionsOf(modelPicker(jev))).map((option) => option.value)).toEqual(["", "jev-latest"]);
    drop(jev);
    const parallel = mount(withProvider("parallel"), "/root/steps/4", { options: { capabilities: said } });
    expect((await optionsOf(modelPicker(parallel))).map((option) => option.value)).toEqual(["", "parallel-fast", "*"]);
  });
  it("writes the model picked through setField, and Not set removes it", async () => {
    const onDoc = vi.fn<Edit>();
    const host = mount(allKinds, "/root/steps/4", { onDoc, options: { capabilities: modelled } });
    await pick(modelPicker(host), "jev-preview");
    const picked = setField(allKinds, "/root/steps/4", "model", "jev-preview");
    expect(onDoc.mock.calls[0]).toEqual([picked.doc, picked]);
    await pick(modelPicker(host), "");
    const removed = setField(picked.doc, "/root/steps/4", "model", undefined);
    expect(onDoc.mock.calls[1]).toEqual([removed.doc, removed]);
  });
  it("opens a model its provider does not list under another model, with its text, and writes what is typed there", async () => {
    const onDoc = vi.fn<Edit>();
    const doc = withProvider("jev", "jev-2025-01");
    const host = mount(doc, "/root/steps/4", { onDoc, options: { capabilities: modelled } });
    expect(modelPicker(host).getAttribute("data-value")).toBe("*");
    expect((await optionsOf(modelPicker(host))).map((option) => option.value)).toEqual(["", "jev-latest", "jev-2026-10", "jev-preview", "*"]);
    const own = fieldOf(host, "model").querySelector<HTMLInputElement>("input")!;
    expect(own.value).toBe("jev-2025-01");
    await leave(own);
    expect(onDoc).not.toHaveBeenCalled();
    await type(own, "jev-2025-06");
    await enter(own);
    const expected = setField(doc, "/root/steps/4", "model", "jev-2025-06");
    expect(onDoc.mock.calls[0]).toEqual([expected.doc, expected]);
    expect(modelPicker(host).getAttribute("data-value")).toBe("*");
    expect(fieldOf(host, "model").querySelector<HTMLInputElement>("input")!.value).toBe("jev-2025-06");
  });
  it("takes another model typed for a node that names none yet", async () => {
    const onDoc = vi.fn<Edit>();
    const host = mount(allKinds, "/root/steps/4", { onDoc, options: { capabilities: modelled } });
    expect(fieldOf(host, "model").querySelector("input")).toBeNull();
    await pick(modelPicker(host), "*");
    const own = fieldOf(host, "model").querySelector<HTMLInputElement>("input")!;
    expect(own.value).toBe("");
    await type(own, "jev-2025-06");
    await enter(own);
    const expected = setField(allKinds, "/root/steps/4", "model", "jev-2025-06");
    expect(onDoc.mock.calls[0]).toEqual([expected.doc, expected]);
  });
  it("draws the model's choices again for the provider picked", async () => {
    const host = mount(allKinds, "/root/steps/4", { options: { capabilities: modelled } });
    await pick(picker(fieldOf(host, "provider"), "Provider")!, "parallel");
    expect((await optionsOf(modelPicker(host))).map((option) => option.value)).toEqual(["", "parallel-fast"]);
    await pick(picker(fieldOf(host, "provider"), "Provider")!, "openrouter");
    expect(fieldOf(host, "model").hasAttribute("data-choice")).toBe(false);
    expect(fieldOf(host, "model").querySelector("input")).toBeTruthy();
  });
  it("keeps a decision node's model a text field where its provider lists no models: one not read yet, one that does not run here, one not listed", () => {
    for (const [caps, provider] of [[modelled, "openrouter"], [capabilities, undefined], [capabilities, "parallel"], [modelled, "acme"]] as const) {
      const host = mount(withProvider(provider), "/root/steps/4", { options: { capabilities: caps } });
      expect(fieldOf(host, "model").querySelector("input"), provider).toBeTruthy();
      expect(fieldOf(host, "model").hasAttribute("data-choice"), provider).toBe(false);
      drop(host);
    }
  });
  it("keeps the plain fields when the host gives no capabilities", async () => {
    const host = mount(allKinds, "/root/steps/4");
    expect(fieldOf(host, "provider").querySelector("input")).toBeTruthy();
    expect(fieldOf(host, "provider").hasAttribute("data-choice")).toBe(false);
    drop(host);
    const call = mount(allKinds, "/root/steps/9/branches/0");
    expect(fieldOf(call, "tool").querySelector("input")).toBeTruthy();
    drop(call);
    const agent = mount(allKinds, "/root/steps/1");
    expect((await optionsOf(picker(fieldOf(agent, "tier"), "Tier")!)).map((option) => option.text)).toEqual(["Not set", "fast", "default", "strong"]);
    expect(fieldOf(agent, "tools").getAttribute("data-input")).toBe("json");
    expect(fieldOf(agent, "tools").querySelector("textarea")).toBeTruthy();
  });
});

describe("NodeForm, a node's schema among its workflow's", () => {
  const OWN = ["In", "Any", "Notes", "Verdict", "Found"];
  it("offers a node's out among the workflow's schemas, and writes the one picked through setField", async () => {
    const onDoc = vi.fn<Edit>();
    const host = mount(allKinds, "/root/steps/1", { onDoc });
    expect(fieldOf(host, "out").getAttribute("data-choice")).toBe("one");
    const out = picker(fieldOf(host, "out"), "Result format")!;
    expect(out.getAttribute("data-value")).toBe("Notes");
    expect((await optionsOf(out)).map((option) => option.value)).toEqual(OWN);
    await pick(out, "Any");
    const expected = setField(allKinds, "/root/steps/1", "out", "Any");
    expect(onDoc.mock.calls[0]).toEqual([expected.doc, expected]);
  });
  it("lets an out a node may leave out be Not set", async () => {
    const out = picker(fieldOf(mount(allKinds, "/root/steps/9/branches/0"), "out"), "Result format")!;
    expect((await optionsOf(out)).map((option) => option.value)).toEqual(["", ...OWN]);
  });
  it("offers a node inside a child workflow its child's schemas, and the workflow node its own workflow's", async () => {
    const child = insert(allKinds, "/root/steps/10/body/workflow/root", "steps", 1, { node: "agent", label: "inner", instructions: "Look at {id}.", out: "ChildIn" }).doc;
    const inner = mount(child, "/root/steps/10/body/workflow/root/steps/1");
    expect((await optionsOf(picker(fieldOf(inner, "out"), "Result format")!)).map((option) => option.value)).toEqual(["Any", "ChildIn"]);
    drop(inner);
    const node = mount(child, "/root/steps/10/body");
    expect((await optionsOf(picker(fieldOf(node, "out"), "Result format")!)).map((option) => option.value)).toEqual(OWN);
  });
  it("keeps the out a text field in a workflow with no schemas", () => {
    const bare = { ...allKinds, schemas: {} } as WorkflowDocument;
    const host = mount(bare, "/root/steps/1");
    expect(fieldOf(host, "out").hasAttribute("data-choice")).toBe(false);
    expect(textControl(host, "out").value).toBe("Notes");
  });
  it("keeps an out that names no schema of the workflow, picked", async () => {
    const doc = setField(allKinds, "/root/steps/1", "out", "Gone").doc;
    const out = picker(fieldOf(mount(doc, "/root/steps/1"), "out"), "Result format")!;
    expect(out.getAttribute("data-value")).toBe("Gone");
    const options = await optionsOf(out);
    expect(options.map((option) => option.value)).toEqual([...OWN, "Gone"]);
    expect(options.at(-1)!.text).toContain("No schema of this workflow");
  });
});

describe("NodeForm, a decision node's rule on its answers", () => {
  const ROUTE = "/root/steps/7";
  const SIFT = "/root/steps/6";
  const gteOf = (host: Element, name: string) => fieldOf(host, name).querySelector<HTMLInputElement>("input")!;
  it("edits a judged route's unsure as its branch, among the route's, and the confidence below which it is taken", async () => {
    const onDoc = vi.fn<Edit>();
    const host = mount(allKinds, ROUTE, { onDoc });
    expect(fieldOf(host, "unsure").getAttribute("data-choice")).toBe("rule");
    const branch = picker(fieldOf(host, "unsure"), "Unsure branch")!;
    expect((await optionsOf(branch)).map((option) => option.value)).toEqual(["", "deep", "quick"]);
    await pick(branch, "quick");
    expect(onDoc).not.toHaveBeenCalled();
    expect(fieldOf(host, "unsure").textContent).toContain("Written once it has a gte.");
    await type(gteOf(host, "unsure"), "0.6");
    await enter(gteOf(host, "unsure"));
    const written = setField(allKinds, ROUTE, "unsure", { branch: "quick", gte: 0.6 });
    expect(onDoc.mock.calls[0]).toEqual([written.doc, written]);
    await pick(picker(fieldOf(host, "unsure"), "Unsure branch")!, "deep");
    const moved = setField(written.doc, ROUTE, "unsure", { branch: "deep", gte: 0.6 });
    expect(onDoc.mock.calls[1]).toEqual([moved.doc, moved]);
    await pick(picker(fieldOf(host, "unsure"), "Unsure branch")!, "");
    const removed = setField(moved.doc, ROUTE, "unsure", undefined);
    expect(onDoc.mock.calls[2]).toEqual([removed.doc, removed]);
  });
  it("refuses a gte that is no number, there, and one with no branch to go with", async () => {
    const onDoc = vi.fn<Edit>();
    const host = mount(allKinds, ROUTE, { onDoc });
    await type(gteOf(host, "unsure"), "0.6");
    await leave(gteOf(host, "unsure"));
    expect(errorOf(host, "unsure")).toBe("Pick the branch first.");
    await type(gteOf(host, "unsure"), "most");
    await leave(gteOf(host, "unsure"));
    expect(errorOf(host, "unsure")).toBe("gte takes a number.");
    expect(onDoc).not.toHaveBeenCalled();
  });
  it("writes unsure with a gte typed before its branch is picked", async () => {
    const onDoc = vi.fn<Edit>();
    const host = mount(allKinds, ROUTE, { onDoc });
    await type(gteOf(host, "unsure"), "0.4");
    await leave(gteOf(host, "unsure"));
    await pick(picker(fieldOf(host, "unsure"), "Unsure branch")!, "deep");
    const written = setField(allKinds, ROUTE, "unsure", { branch: "deep", gte: 0.4 });
    expect(onDoc.mock.calls).toEqual([[written.doc, written]]);
    expect(errorOf(host, "unsure")).toBeNull();
  });
  it("edits a sift's keep as the question it keeps on, among its schema's, and the least answer kept", async () => {
    const onDoc = vi.fn<Edit>();
    const host = mount(allKinds, SIFT, { onDoc });
    expect(fieldOf(host, "keep").getAttribute("data-choice")).toBe("rule");
    const path = picker(fieldOf(host, "keep"), "question")!;
    const options = await optionsOf(path);
    expect(options.map((option) => option.value)).toEqual(["", "valid", "valid.confidence"]);
    expect(options.find((option) => option.value === "valid")!.text).toContain("Does the text name a real thing?");
    await pick(path, "valid");
    expect(gteOf(host, "keep").value).toBe("0.5");
    const kept = setField(allKinds, SIFT, "keep", { path: "valid" });
    expect(onDoc.mock.calls[0]).toEqual([kept.doc, kept]);
    await type(gteOf(host, "keep"), "0.8");
    await leave(gteOf(host, "keep"));
    const least = setField(kept.doc, SIFT, "keep", { path: "valid", gte: 0.8 });
    expect(onDoc.mock.calls[1]).toEqual([least.doc, least]);
    await type(gteOf(host, "keep"), "");
    await leave(gteOf(host, "keep"));
    const any = setField(least.doc, SIFT, "keep", { path: "valid" });
    expect(onDoc.mock.calls[2]).toEqual([any.doc, any]);
  });
  it("keeps a rule's part that names nothing the node has, picked", async () => {
    const doc = setField(setField(allKinds, SIFT, "keep", { path: "gone", gte: 2 }).doc, ROUTE, "unsure", { branch: "lost", gte: 0.5 }).doc;
    const keep = picker(fieldOf(mount(doc, SIFT), "keep"), "question")!;
    expect(keep.getAttribute("data-value")).toBe("gone");
    expect((await optionsOf(keep)).map((option) => option.value)).toEqual(["", "valid", "valid.confidence", "gone"]);
    drop(document.querySelector("[data-node-form]")!.parentElement!);
    const host = mount(doc, ROUTE);
    expect(picker(fieldOf(host, "unsure"), "Unsure branch")!.getAttribute("data-value")).toBe("lost");
    expect(gteOf(host, "unsure").value).toBe("0.5");
  });
});

describe("NodeForm, the names a node reads", () => {
  const unsetOf = (host: Element, name: string) => fieldOf(host, name).querySelector("[data-unset]")?.textContent ?? null;
  it("warns on a field that reads a name nothing before the node sets, and only there", () => {
    const doc = setField(allKinds, "/root/steps/4", "state", { text: "{nothere}", notes: "{notes.summary}" }).doc;
    const host = mount(doc, "/root/steps/4");
    expect(unsetOf(host, "state")).toBe("Nothing before this node is known to set “nothere”.");
    expect(fieldOf(host, "state").querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelectorAll("[data-unset]")).toHaveLength(1);
  });
  it("warns on a read of a name only a later node sets, and on a state path", () => {
    const later = mount(setField(allKinds, "/root/steps/1", "state", { p: "{plan}" }).doc, "/root/steps/1");
    expect(unsetOf(later, "state")).toContain("“plan”");
    drop(later);
    const path = mount(setField(allKinds, "/root/steps/5", "itemsPath", "nowhere").doc, "/root/steps/5");
    expect(unsetOf(path, "itemsPath")).toContain("“nowhere”");
  });
  it("takes an optional read, which the run fills with null while unset, as no unset read", () => {
    const optional = mount(setField(allKinds, "/root/steps/1", "state", { p: "{plan?}" }).doc, "/root/steps/1");
    expect(optional.querySelector("[data-unset]")).toBeNull();
    drop(optional);
    const required = mount(setField(allKinds, "/root/steps/1", "state", { p: "{plan}" }).doc, "/root/steps/1");
    expect(unsetOf(required, "state")).toBe("Nothing before this node is known to set “plan”.");
  });
  it("reads each field with what that field sees: a describe its own item, a map body its map's", () => {
    expect(mount(allKinds, "/root/steps/5").querySelector("[data-unset]")).toBeNull();
    drop(document.querySelector("[data-node-form]")!.parentElement!);
    expect(mount(allKinds, "/root/steps/10/body").querySelector("[data-unset]")).toBeNull();
  });
  it("writes a read of an unset name all the same, and warns once it is written", async () => {
    const onDoc = vi.fn<Edit>();
    const host = mount(allKinds, "/root/steps/4", { onDoc });
    await pick(picker(fieldOf(host, "state"), "text value")!, "*");
    await type(labelled(host, "text value, typed") as HTMLInputElement, "{gone}");
    await leave(labelled(host, "text value, typed")!);
    const expected = setField(allKinds, "/root/steps/4", "state", { text: "{gone}" });
    expect(onDoc.mock.calls[0]).toEqual([expected.doc, expected]);
    expect(unsetOf(host, "state")).toContain("“gone”");
  });

  /** Types `text` with the cursor at its end, as a person does. */
  const options = () => [...document.querySelectorAll('[role="listbox"] [role="option"]')].map((option) => option.getAttribute("data-value"));
  const key = async (control: Element, name: string) => { await act(async () => { control.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true })); }); };
  /** Types an open placeholder into the pick's describe with the view `view` px tall, the field's box spanning `top` to
   *  `top + 30` and the list `list` px tall at most: where the list opens, and the height it is held to. */
  const listPlaced = async (view: number, top: number, list: number) => {
    vi.stubGlobal("innerHeight", view);
    const rect = (y: number, h: number) => ({ top: y, bottom: y + h, height: h, left: 0, right: 300, width: 300, x: 0, y, toJSON: () => ({}) }) as DOMRect;
    const rects = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute("role") === "listbox") return rect(top + 32, this.style.maxHeight ? Math.min(list, parseFloat(this.style.maxHeight)) : list);
      if (this.querySelector(':scope > [role="listbox"]') || this.querySelector(":scope > textarea, :scope > input")) return rect(top, 30);
      return rect(0, 0);
    });
    try {
      const host = mount(allKinds, "/root/steps/5");
      await type(textControl(host, "describe"), "{item.id} for {no");
      const shown = document.querySelector<HTMLElement>('[role="listbox"]')!;
      return { opens: shown.getAttribute("data-opens"), held: shown.style.maxHeight };
    } finally {
      rects.mockRestore();
      vi.unstubAllGlobals();
    }
  };
  it("opens the list of names downward where the view has the room for it there", async () => {
    expect(await listPlaced(900, 300, 240)).toEqual({ opens: "down", held: "" });
  });
  it("opens the list upward where the room below is short of it and the room above is not", async () => {
    expect(await listPlaced(900, 820, 240)).toEqual({ opens: "up", held: "" });
  });
  it("with room for it on neither side, opens the list downward, held short to end inside the view", async () => {
    // A 400 px view, the field's box from 150 to 180: 220 px below it, 150 above, for a list 240 px tall.
    expect(await listPlaced(400, 150, 240)).toEqual({ opens: "down", held: `${400 - 180 - 8}px` });
  });
  it("completes an open {placeholder} from the names set before the node, and writes nothing until the field is left", async () => {
    const onDoc = vi.fn<Edit>();
    const host = mount(allKinds, "/root/steps/5", { onDoc });
    const describe = textControl(host, "describe");
    await type(describe, "{item.id} for {no");
    expect(options()).toEqual(["notes"]);
    expect(document.querySelector('[role="listbox"]')!.textContent).toContain("research");
    await key(describe, "Enter");
    expect(describe.value).toBe("{item.id} for {notes}");
    expect(options()).toEqual([]);
    expect(onDoc).not.toHaveBeenCalled();
    await leave(describe);
    const expected = setField(allKinds, "/root/steps/5", "describe", "{item.id} for {notes}");
    expect(onDoc.mock.calls[0]).toEqual([expected.doc, expected]);
  });
  it("offers what the field itself reads: a describe its own item, among the rest", async () => {
    const host = mount(allKinds, "/root/steps/5");
    await type(textControl(host, "describe"), "{it");
    expect(options()).toEqual(["items", "item", "item_index"]);
    await key(textControl(host, "describe"), "ArrowDown");
    await key(textControl(host, "describe"), "Tab");
    expect(textControl(host, "describe").value).toBe("{item}");
  });
  it("scrolls the list to keep the suggestion the arrow keys are on in view", async () => {
    // Rows 32 px tall, the list showing two of them.
    const top = vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (this: HTMLElement) { return this.getAttribute("role") === "option" ? [...this.parentElement!.children].indexOf(this) * 32 : 0; });
    const tall = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) { return this.getAttribute("role") === "option" ? 32 : 0; });
    const shows = vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(function (this: Element) { return this.getAttribute("role") === "listbox" ? 64 : 0; });
    try {
      const host = mount(allKinds, "/root/steps/5");
      const describe = textControl(host, "describe");
      await type(describe, "{");
      const count = options().length;
      expect(count).toBeGreaterThan(3);
      const list = document.querySelector<HTMLElement>('[role="listbox"]')!;
      const scrolled = [];
      for (const name of ["ArrowDown", "ArrowDown", "ArrowDown", "ArrowUp", "ArrowUp", "ArrowUp", "ArrowUp"]) {
        await key(describe, name);
        scrolled.push(list.scrollTop);
      }
      // Down to row 1, shown already; to 2 and 3, a row further each. Up to 2, shown already; to 1 and 0, a row back each.
      // Up again wraps to the last row, at the list's end.
      expect(scrolled).toEqual([0, 32, 64, 64, 32, 0, (count - 2) * 32]);
    } finally {
      top.mockRestore();
      tall.mockRestore();
      shows.mockRestore();
    }
  });
  it("takes a name in place of the whole name the cursor is in, keeping a path or a ? after it, and leaves the cursor after the placeholder", async () => {
    const host = mount(allKinds, "/root/steps/5");
    const describe = textControl(host, "describe");
    /** Types `value` with the cursor after its first `{no` or `{to`, as when it is moved back into a name and typed in. */
    const typeAt = async (value: string, at: string) => {
      const proto = describe instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(describe, value);
      const caret = value.indexOf(at) + at.length;
      describe.setSelectionRange(caret, caret);
      await act(async () => { describe.dispatchEvent(new Event("input", { bubbles: true })); });
    };
    for (const [typed, at, taken] of [
      ["for {notes} now", "{no", "for {notes} now"],
      ["for {nothere.summary} now", "{no", "for {notes.summary} now"],
      ["{toxx?}", "{to", "{topic?}"],
      ["for {no now", "{no", "for {notes} now"],
      ["see {nofile.txt", "{no", "see {notes}file.txt"],
    ] as const) {
      await typeAt(typed, at);
      expect(options()).toEqual([at === "{no" ? "notes" : "topic"]);
      await key(describe, "Enter");
      expect([describe.value, describe.selectionStart]).toEqual([taken, taken.lastIndexOf("}") + 1]);
    }
  });
  it("takes a path in place of the whole path the cursor is in", async () => {
    const deeper = setSchema(allKinds, "Notes", { type: "object", required: ["summary"], properties: { summary: { type: "object", properties: { short: { type: "string" } } } } }).doc;
    const host = mount(deeper, "/root/steps/5");
    const describe = textControl(host, "describe");
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(describe, "for {notes.summary.short} now");
    describe.setSelectionRange("for {notes.".length, "for {notes.".length);
    await act(async () => { describe.dispatchEvent(new Event("input", { bubbles: true })); });
    expect(options()).toEqual(["notes.summary", "notes.summary.short"]);
    await key(describe, "ArrowDown");
    await key(describe, "Enter");
    expect(describe.value).toBe("for {notes.summary.short} now");
  });
  it("completes inside a JSON field's strings", async () => {
    const host = mount(allKinds, "/root/steps/9/branches/0");
    await type(textControl(host, "args"), '{ "id": "{to');
    expect(options()).toEqual(["topic"]);
  });
  it("offers nothing in a field the run does not fill, such as instructions", async () => {
    const host = mount(allKinds, "/root/steps/2");
    await type(textControl(host, "instructions"), "Plan from {no");
    expect(document.querySelector('[role="listbox"]')).toBeNull();
  });
  it("closes the list on Escape and keeps what was typed; a second Escape puts the value back", async () => {
    const host = mount(allKinds, "/root/steps/5");
    const describe = textControl(host, "describe");
    await type(describe, "{to");
    expect(options()).toEqual(["topic"]);
    await key(describe, "Escape");
    expect(options()).toEqual([]);
    expect(describe.value).toBe("{to");
    await key(describe, "Escape");
    expect(describe.value).toBe("{item.id}");
  });
});

describe("NodeForm, a judged route's branches", () => {
  const ROUTE = "/root/steps/7";
  const criteriaOf = (host: Element, branch: string) => host.querySelector<HTMLTextAreaElement>(`[data-branch="${branch}"] textarea`)!;
  it("edits each branch's criteria, under the route's question, through setBranchCriteria", async () => {
    const onDoc = vi.fn<Edit>();
    const host = mount(allKinds, ROUTE, { onDoc });
    const section = host.querySelector("[data-branch-criteria]")!;
    expect([...section.querySelectorAll("[data-branch]")].map((branch) => branch.getAttribute("data-branch"))).toEqual(["deep", "quick"]);
    expect(fieldOf(host, "instructions").nextElementSibling).toBe(section);
    expect(criteriaOf(host, "deep").value).toBe("It needs a closer look.");
    await leave(criteriaOf(host, "deep"));
    expect(onDoc).not.toHaveBeenCalled();
    await type(criteriaOf(host, "quick"), "It is short and plain.");
    await leave(criteriaOf(host, "quick"));
    const written = setBranchCriteria(allKinds, ROUTE, "quick", "It is short and plain.");
    expect(onDoc.mock.calls[0]).toEqual([written.doc, written]);
    await type(criteriaOf(host, "deep"), "");
    await leave(criteriaOf(host, "deep"));
    const removed = setBranchCriteria(written.doc, ROUTE, "deep", undefined);
    expect(onDoc.mock.calls[1]).toEqual([removed.doc, removed]);
  });
  it("puts a branch's criteria back on Escape", async () => {
    const host = mount(allKinds, ROUTE);
    await type(criteriaOf(host, "deep"), "Hmm");
    await act(async () => { criteriaOf(host, "deep").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(criteriaOf(host, "deep").value).toBe("It needs a closer look.");
  });
  it("shows a route by value no criteria, and a read-only route its criteria as text", () => {
    expect(mount(allKinds, "/root/steps/8").querySelector("[data-branch-criteria]")).toBeNull();
    drop(document.querySelector("[data-node-form]")!.parentElement!);
    const host = mount(allKinds, ROUTE, { readOnly: true });
    expect(host.querySelector("[data-branch-criteria] textarea")).toBeNull();
    expect(host.querySelector('[data-branch="quick"]')!.textContent).toContain("It is plain.");
  });
});

describe("NodeForm, a route's branch names", () => {
  const ROUTE = "/root/steps/7";
  const VALUE = "/root/steps/8";
  const nameOf = (host: Element, branch: string) => host.querySelector<HTMLInputElement>(`[data-branch="${branch}"] input`)!;
  const criteriaOf = (host: Element, branch: string) => host.querySelector<HTMLTextAreaElement>(`[data-branch="${branch}"] textarea`)!;
  const refusal = (edit: () => unknown) => { try { edit(); } catch (error) { return (error as EditError).message; } throw new Error("the edit wrote"); };
  it("renames a route by value's branch, the text that takes it, through renameBranch, under its valuePath", async () => {
    const onDoc = vi.fn<Edit>();
    const host = mount(allKinds, VALUE, { onDoc });
    const section = host.querySelector("[data-branches]")!;
    expect(fieldOf(host, "valuePath").nextElementSibling).toBe(section);
    expect([...section.querySelectorAll("[data-branch]")].map((branch) => branch.getAttribute("data-branch"))).toEqual(["known", "other"]);
    expect(section.querySelector('[data-branch="known"]')!.textContent).toContain("The text at topic that takes this branch, matched exactly.");
    expect(nameOf(host, "known").value).toBe("known");
    await leave(nameOf(host, "known"));
    expect(onDoc).not.toHaveBeenCalled();
    await type(nameOf(host, "other"), "billing");
    await leave(nameOf(host, "other"));
    const renamed = renameBranch(allKinds, VALUE, "other", "billing");
    expect(onDoc.mock.calls[0]).toEqual([renamed.doc, renamed]);
    expect(at(renamed.doc, VALUE).otherwise).toBe("billing");
    expect(nameOf(host, "billing").value).toBe("billing");
  });
  it("keeps the focus in a branch's name once Enter renames it", async () => {
    const host = mount(allKinds, VALUE);
    const name = nameOf(host, "other");
    act(() => name.focus());
    await type(name, "billing");
    await enter(name);
    expect(nameOf(host, "billing").value).toBe("billing");
    expect(document.activeElement).toBe(nameOf(host, "billing"));
  });
  it("takes the keyboard to the renamed branch's criteria when Tab renames it, and leaves a focus that went elsewhere", async () => {
    const host = mount(allKinds, ROUTE);
    await act(async () => nameOf(host, "quick").focus());
    await type(nameOf(host, "quick"), "fast");
    await act(async () => criteriaOf(host, "quick").focus());
    expect(document.activeElement).toBe(criteriaOf(host, "fast"));
    await act(async () => nameOf(host, "fast").focus());
    await type(nameOf(host, "fast"), "plain");
    const elsewhere = textControl(host, "instructions");
    await act(async () => elsewhere.focus());
    expect(nameOf(host, "plain").value).toBe("plain");
    expect(document.activeElement).toBe(elsewhere);
  });
  it("takes a refused name's reason away once the name is put back, by Escape or typed", async () => {
    const host = mount(allKinds, VALUE);
    const alertOf = () => host.querySelector('[data-branch="known"] [role="alert"]');
    await type(nameOf(host, "known"), "other");
    await leave(nameOf(host, "known"));
    expect(alertOf()).not.toBeNull();
    await act(async () => { nameOf(host, "known").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(nameOf(host, "known").value).toBe("known");
    expect(alertOf()).toBeNull();
    await type(nameOf(host, "known"), "other");
    await leave(nameOf(host, "known"));
    expect(alertOf()).not.toBeNull();
    await type(nameOf(host, "known"), "known");
    await leave(nameOf(host, "known"));
    expect(alertOf()).toBeNull();
  });
  it("refuses a branch name another branch has, inline, keeps what was typed, and writes nothing", async () => {
    const onDoc = vi.fn<Edit>();
    const host = mount(allKinds, VALUE, { onDoc });
    await type(nameOf(host, "known"), "other");
    await leave(nameOf(host, "known"));
    expect(onDoc).not.toHaveBeenCalled();
    expect(host.querySelector('[data-branch="known"] [role="alert"]')!.textContent).toBe(refusal(() => renameBranch(allKinds, VALUE, "known", "other")));
    expect(nameOf(host, "known").value).toBe("other");
  });
  it("picks a route by value's otherwise among its branches through setField, and Not set removes it", async () => {
    const onDoc = vi.fn<Edit>();
    const host = mount(allKinds, VALUE, { onDoc });
    expect((await optionsOf(picker(fieldOf(host, "otherwise"), "Otherwise")!)).map((option) => option.value)).toEqual(["", "known", "other"]);
    await pick(picker(fieldOf(host, "otherwise"), "Otherwise")!, "known");
    const picked = setField(allKinds, VALUE, "otherwise", "known");
    expect(onDoc.mock.calls[0]).toEqual([picked.doc, picked]);
    await pick(picker(fieldOf(host, "otherwise"), "Otherwise")!, "");
    const removed = setField(picked.doc, VALUE, "otherwise", undefined);
    expect(onDoc.mock.calls[1]).toEqual([removed.doc, removed]);
  });
  it("writes a branch named * picked as otherwise, with no box to type one: the picker takes no value off its list", async () => {
    const onDoc = vi.fn<Edit>();
    const starred = renameBranch(allKinds, VALUE, "known", "*").doc;
    const host = mount(starred, VALUE, { onDoc });
    await pick(picker(fieldOf(host, "otherwise"), "Otherwise")!, "*");
    const picked = setField(starred, VALUE, "otherwise", "*");
    expect(onDoc.mock.calls[0]).toEqual([picked.doc, picked]);
    expect(labelled(host, "Otherwise, typed")).toBeNull();
  });
  it("shows an otherwise that names a branch called * as that branch, with no box to type one, and picks another as ever", async () => {
    const onDoc = vi.fn<Edit>();
    const starred = renameBranch(allKinds, VALUE, "known", "*").doc;
    const named = setField(starred, VALUE, "otherwise", "*").doc;
    const host = mount(named, VALUE, { onDoc });
    const otherwise = picker(fieldOf(host, "otherwise"), "Otherwise")!;
    expect(otherwise.getAttribute("data-value")).toBe("*");
    expect(wordsOf(otherwise)).toBe("*");
    expect(labelled(host, "Otherwise, typed")).toBeNull();
    await pick(otherwise, "other");
    const picked = setField(named, VALUE, "otherwise", "other");
    expect(onDoc.mock.calls[0]).toEqual([picked.doc, picked]);
    expect(labelled(host, "Otherwise, typed")).toBeNull();
  });
  it("renames a judged route's branch with its criteria, and still edits the criteria under each name", async () => {
    const onDoc = vi.fn<Edit>();
    const host = mount(allKinds, ROUTE, { onDoc });
    await type(nameOf(host, "quick"), "fast");
    await leave(nameOf(host, "quick"));
    const renamed = renameBranch(allKinds, ROUTE, "quick", "fast");
    expect(onDoc.mock.calls[0]).toEqual([renamed.doc, renamed]);
    expect(criteriaOf(host, "fast").value).toBe("It is plain.");
    await type(criteriaOf(host, "fast"), "It is short.");
    await leave(criteriaOf(host, "fast"));
    const written = setBranchCriteria(renamed.doc, ROUTE, "fast", "It is short.");
    expect(onDoc.mock.calls[1]).toEqual([written.doc, written]);
  });
});

describe("NodeForm, the schema a node owns", () => {
  const JUDGE = "/root/steps/4";
  const CHECK = {
    type: "object", additionalProperties: false, required: ["real", "tone", "grade"],
    properties: {
      real: { type: "boolean", description: "Is it real?" },
      tone: { type: "string", enum: ["calm", "angry"], description: "What is its tone?", criteria: { angry: "It shouts." } },
      grade: { type: "integer", description: "How good is it?", criteria: ["Poor.", "Good."] },
    },
  };
  const owned = setField(setSchema(allKinds, "Check", CHECK).doc, JUDGE, "out", "Check").doc;
  const schemaOf = (doc: WorkflowDocument, id: string) => (doc.schemas as Record<string, Record<string, unknown>>)[id]!;
  const control = (host: Element, label: string) => host.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[data-schema] [aria-label="${label}"]`)!;
  const button = (host: Element, label: string) => [...host.querySelectorAll<HTMLButtonElement>("[data-schema] button")].find((b) => b.textContent === label || b.getAttribute("aria-label") === label)!;
  const click = async (target: HTMLElement) => { await act(async () => { target.click(); }); };
  /** The edit each change makes: setSchema with the schema as it should then be. */
  const expectSchema = (onDoc: ReturnType<typeof vi.fn<Edit>>, call: number, before: WorkflowDocument, schema: Record<string, unknown>) => {
    const expected = setSchema(before, "Check", schema);
    expect(onDoc.mock.calls[call]).toEqual([expected.doc, expected]);
    return expected.doc;
  };
  it("edits a judge's own question schema as its questions: instructions, options and their criteria, levels", async () => {
    const onDoc = vi.fn<Edit>();
    const host = mount(owned, JUDGE, { onDoc });
    const section = host.querySelector('[data-schema="Check"]')!;
    expect([...section.querySelectorAll("[data-question]")].map((q) => q.getAttribute("data-question"))).toEqual(["real", "tone", "grade"]);
    await type(control(host, "real instructions"), "Does it name a real thing?");
    await leave(control(host, "real instructions"));
    let doc = expectSchema(onDoc, 0, owned, { ...CHECK, properties: { ...CHECK.properties, real: { type: "boolean", description: "Does it name a real thing?" } } });
    await type(control(host, "real criteria · yes"), "A record of it exists.");
    await leave(control(host, "real criteria · yes"));
    doc = expectSchema(onDoc, 1, doc, { ...schemaOf(doc, "Check"), properties: { ...(schemaOf(doc, "Check").properties as object), real: { type: "boolean", description: "Does it name a real thing?", criteria: { true: "A record of it exists." } } } });
    await click(button(host, "Add an option to tone"));
    await type(control(host, "tone option 3"), "flat");
    await leave(control(host, "tone option 3"));
    const tone = { type: "string", enum: ["calm", "angry", "flat"], description: "What is its tone?", criteria: { angry: "It shouts." } };
    doc = expectSchema(onDoc, 2, doc, { ...schemaOf(doc, "Check"), properties: { ...(schemaOf(doc, "Check").properties as object), tone } });
    await type(control(host, "grade level 1"), "Good enough.");
    await leave(control(host, "grade level 1"));
    expectSchema(onDoc, 3, doc, { ...schemaOf(doc, "Check"), properties: { ...(schemaOf(doc, "Check").properties as object), grade: { type: "integer", description: "How good is it?", criteria: ["Poor.", "Good enough."] } } });
  });
  it("keeps Enter a line break in a question's instructions, a box of several lines that only the args form saves on Enter", async () => {
    const onDoc = vi.fn<Edit>();
    const host = mount(owned, JUDGE, { onDoc });
    const instructions = control(host, "real instructions");
    expect(instructions.tagName).toBe("TEXTAREA");
    await type(instructions, "Does it name\na real thing?");
    const pressed = await keyDown(instructions, { key: "Enter" });
    expect(pressed.defaultPrevented, "Enter breaks the line").toBe(false);
    expect(onDoc).not.toHaveBeenCalled();
  });
  it("renames, adds and removes a question, its place among the required ones following", async () => {
    const onDoc = vi.fn<Edit>();
    const host = mount(owned, JUDGE, { onDoc });
    await type(control(host, "question tone"), "mood");
    await enter(control(host, "question tone"));
    let doc = expectSchema(onDoc, 0, owned, { ...CHECK, required: ["real", "mood", "grade"], properties: { real: CHECK.properties.real, mood: CHECK.properties.tone, grade: CHECK.properties.grade } });
    await click(button(host, "Remove grade"));
    doc = expectSchema(onDoc, 1, doc, { ...CHECK, required: ["real", "mood"], properties: { real: CHECK.properties.real, mood: CHECK.properties.tone } });
    await click(button(host, "Add a question"));
    expectSchema(onDoc, 2, doc, { ...CHECK, required: ["real", "mood", "question"], properties: { real: CHECK.properties.real, mood: CHECK.properties.tone, question: { type: "boolean" } } });
    expect(host.querySelector('[data-schema] [data-problems]')!.textContent).toContain("a question needs a description");
  });
  it("writes nothing when a question's kind is picked again, which would start its rows again", async () => {
    const onDoc = vi.fn<Edit>();
    const host = mount(owned, JUDGE, { onDoc });
    await pick(picker(host.querySelector('[data-question="tone"]')!, "tone kind")!, "choice");
    expect(onDoc).not.toHaveBeenCalled();
  });
  it("starts the questions of a judge whose own schema has none yet", async () => {
    const onDoc = vi.fn<Edit>();
    const empty = setField(setSchema(allKinds, "Check", { type: "object" }).doc, JUDGE, "out", "Check").doc;
    const host = mount(empty, JUDGE, { onDoc });
    expect(host.querySelectorAll("[data-question]")).toHaveLength(0);
    await click(button(host, "Add a question"));
    expectSchema(onDoc, 0, empty, { type: "object", properties: { question: { type: "boolean" } } });
  });
  it("carries a sift question's new name into the keep that names it, in the same edit", async () => {
    const SIFT = "/root/steps/6";
    const QS = { type: "object", additionalProperties: false, required: ["valid"], properties: { valid: { type: "boolean", description: "Is it real?" } } };
    for (const kept of ["valid", "valid.confidence"]) {
      const doc = setField(setField(setSchema(allKinds, "Kept", QS).doc, SIFT, "out", "Kept").doc, SIFT, "keep", { path: kept, gte: 0.5 }).doc;
      const onDoc = vi.fn<Edit>();
      const host = mount(doc, SIFT, { onDoc });
      await type(control(host, "question valid"), "real");
      await enter(control(host, "question valid"));
      expect(onDoc, kept).toHaveBeenCalledTimes(1);
      const renamed = setSchema(doc, "Kept", { ...QS, required: ["real"], properties: { real: QS.properties.valid } }).doc;
      expect(onDoc.mock.calls[0]![0], kept).toEqual(setField(renamed, SIFT, "keep", { path: kept.replace("valid", "real"), gte: 0.5 }).doc);
      drop(host);
    }
  });
  it("refuses to remove the question a sift's keep names, and says to keep on another first", async () => {
    const SIFT = "/root/steps/6";
    const QS = { type: "object", required: ["valid", "tone"], properties: { valid: { type: "boolean", description: "Is it real?" }, tone: { type: "boolean", description: "Is it calm?" } } };
    const doc = setField(setField(setSchema(allKinds, "Kept", QS).doc, SIFT, "out", "Kept").doc, SIFT, "keep", { path: "valid.confidence", gte: 0.5 }).doc;
    const onDoc = vi.fn<Edit>();
    const host = mount(doc, SIFT, { onDoc });
    await click(button(host, "Remove valid"));
    expect(onDoc).not.toHaveBeenCalled();
    expect(host.querySelector('[data-schema] [role="alert"]')!.textContent).toBe("Keep is on “valid”: put Keep on another question first.");
    await click(button(host, "Remove tone"));
    expect(onDoc).toHaveBeenCalledTimes(1);
  });
  it("refuses a choice's option named as another of its options, renamed or added, so neither option's criteria are lost", async () => {
    const tone = { ...CHECK.properties.tone, criteria: { calm: "It is quiet.", angry: "It shouts." } };
    const doc = setField(setSchema(allKinds, "Check", { ...CHECK, properties: { ...CHECK.properties, tone } }).doc, JUDGE, "out", "Check").doc;
    const onDoc = vi.fn<Edit>();
    const host = mount(doc, JUDGE, { onDoc });
    const alert = () => host.querySelector('[data-schema] [role="alert"]')?.textContent;
    const escape = async (target: Element) => { await act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); }); };
    // Renamed: angry to calm. What was typed stays to be fixed, and Escape puts the name back.
    await type(control(host, "tone option 2"), "calm");
    await enter(control(host, "tone option 2"));
    expect(onDoc).not.toHaveBeenCalled();
    expect(alert()).toBe("“tone” has an option named “calm” already.");
    expect(control(host, "tone option 2").value).toBe("calm");
    await escape(control(host, "tone option 2"));
    expect(control(host, "tone option 2").value).toBe("angry");
    // Added: a second calm. The add box stays open with what was typed, and takes a name of its own.
    await click(button(host, "Add an option to tone"));
    await type(control(host, "tone option 3"), "calm");
    await leave(control(host, "tone option 3"));
    expect(onDoc).not.toHaveBeenCalled();
    expect(alert()).toBe("“tone” has an option named “calm” already.");
    expect(control(host, "tone option 3").value).toBe("calm");
    await type(control(host, "tone option 3"), "flat");
    await leave(control(host, "tone option 3"));
    expect(onDoc).toHaveBeenCalledTimes(1);
    expect(schemaOf(onDoc.mock.calls[0]![0], "Check").properties).toEqual({ ...CHECK.properties, tone: { ...tone, enum: ["calm", "angry", "flat"] } });
    expect(alert()).toBeUndefined();
  });
  it("lets a choice that holds a name twice already be edited and repaired, and refuses only an edit that adds a copy", async () => {
    // Written so elsewhere (the workflow's JSON): two pairs.
    const tone = { ...CHECK.properties.tone, enum: ["calm", "angry", "calm", "angry"] };
    const doc = setField(setSchema(allKinds, "Check", { ...CHECK, properties: { ...CHECK.properties, tone } }).doc, JUDGE, "out", "Check").doc;
    const onDoc = vi.fn<Edit>();
    const host = mount(doc, JUDGE, { onDoc });
    const enumOf = (call: number) => (schemaOf(onDoc.mock.calls[call]![0], "Check").properties as Record<string, { enum?: string[]; description?: string; criteria?: Record<string, string> }>).tone!;
    // Its instructions change as any question's do.
    await type(control(host, "tone instructions"), "Which tone?");
    await leave(control(host, "tone instructions"));
    expect(onDoc).toHaveBeenCalledTimes(1);
    expect(enumOf(0)).toMatchObject({ enum: ["calm", "angry", "calm", "angry"], description: "Which tone?" });
    // Copies are one option in the schema, with one criteria: an edit to the first copy's is the edit of both, not lost
    // to the last copy's.
    await type(control(host, "tone criteria · angry"), "It yells.");
    await leave(control(host, "tone criteria · angry"));
    expect(onDoc).toHaveBeenCalledTimes(2);
    expect(enumOf(1)).toMatchObject({ enum: ["calm", "angry", "calm", "angry"], criteria: { angry: "It yells." } });
    // A copy renamed away: one pair left.
    await type(control(host, "tone option 3"), "flat");
    await enter(control(host, "tone option 3"));
    expect(onDoc).toHaveBeenCalledTimes(3);
    expect(enumOf(2).enum).toEqual(["calm", "angry", "flat", "angry"]);
    // A name made a copy of another is still refused.
    await type(control(host, "tone option 4"), "calm");
    await enter(control(host, "tone option 4"));
    expect(onDoc).toHaveBeenCalledTimes(3);
    expect(host.querySelector('[data-schema] [role="alert"]')?.textContent).toBe("“tone” has an option named “calm” already.");
    // The last copy removed: no name twice, and the criteria kept.
    await click(button(host, "Remove option angry from tone"));
    expect(onDoc).toHaveBeenCalledTimes(4);
    expect(enumOf(3)).toMatchObject({ enum: ["calm", "flat", "angry"], criteria: { angry: "It yells." } });
    // Three copies: one renamed away is written; renamed back, it adds a copy and is refused.
    drop(host);
    const triple = setField(setSchema(allKinds, "Check", { ...CHECK, properties: { ...CHECK.properties, tone: { type: "string", enum: ["a", "a", "a"], description: "What is its tone?" } } }).doc, JUDGE, "out", "Check").doc;
    const onTriple = vi.fn<Edit>();
    const three = mount(triple, JUDGE, { onDoc: onTriple });
    await type(control(three, "tone option 2"), "b");
    await enter(control(three, "tone option 2"));
    expect(onTriple).toHaveBeenCalledTimes(1);
    expect((schemaOf(onTriple.mock.calls[0]![0], "Check").properties as Record<string, { enum?: string[] }>).tone!.enum).toEqual(["a", "b", "a"]);
    await type(control(three, "tone option 2"), "a");
    await enter(control(three, "tone option 2"));
    expect(onTriple).toHaveBeenCalledTimes(1);
    expect(three.querySelector('[data-schema] [role="alert"]')?.textContent).toBe("“tone” has an option named “a” already.");
  });
  it("edits a schema of another kind as JSON, and refuses text that is not JSON", async () => {
    const onDoc = vi.fn<Edit>();
    const path = "/root/steps/9/branches/0";
    const host = mount(allKinds, path, { onDoc });
    const json = control(host, "Schema Found");
    expect(JSON.parse(json.value)).toEqual(schemaOf(allKinds, "Found"));
    await type(json, '{ "type": "object" }');
    await leave(json);
    const expected = setSchema(allKinds, "Found", { type: "object" });
    expect(onDoc.mock.calls[0]).toEqual([expected.doc, expected]);
    await type(control(host, "Schema Found"), "{ type");
    await leave(control(host, "Schema Found"));
    expect(host.querySelector('[data-schema] [role="alert"]')!.textContent).toContain("Not JSON");
    expect(onDoc).toHaveBeenCalledTimes(1);
  });
  it("edits no schema another node names too, and says which", () => {
    const host = mount(allKinds, JUDGE);
    const section = host.querySelector('[data-schema="Verdict"]')!;
    expect(section.textContent).toContain("/root/steps/6/out");
    expect(section.querySelectorAll("input, textarea, button")).toHaveLength(0);
  });
});

describe("NodeForm, a schema for an out that names none", () => {
  const SCHEMA = { type: "object", additionalProperties: false, required: [], properties: {} };
  const QUESTION = { ...SCHEMA, required: ["question"], properties: { question: { type: "boolean" } } };
  const NEW = "/root/steps/1";
  /** all-kinds with a node of `kind` from the palette, as the canvas inserts one, second in its chain. */
  const placed = (kind: string) => insert(allKinds, "/root", "steps", 1, placeholderNode(allKinds, kind)).doc;
  const buttonOf = (host: Element, text: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === text) ?? null;
  const click = async (target: HTMLElement) => { await act(async () => { target.click(); }); };
  const questionsShown = (host: Element, id: string) => [...host.querySelectorAll(`[data-schema="${id}"] [data-question]`)].map((q) => q.getAttribute("data-question"));
  it("gives a judge from the palette its first question: the schema and its out in one edit, so one undo step", async () => {
    const doc = placed("judge");
    expect(at(doc, NEW).out).toBe("");
    const onDoc = vi.fn<Edit>();
    const host = mount(doc, NEW, { onDoc });
    await click(buttonOf(host, "Add a question")!);
    expect(onDoc).toHaveBeenCalledTimes(1);
    const [next, result] = onDoc.mock.calls[0]!;
    expect(next).toEqual(setField(setSchema(doc, "Judge", QUESTION).doc, NEW, "out", "Judge").doc);
    expect(result.doc).toBe(next);
    expect(result.changed).toContain(NEW);
    expect(questionsShown(host, "Judge")).toEqual(["question"]);
  });
  it("names the new schema from the node's key, apart from the schemas its workflow has", async () => {
    const doc = setField(allKinds, "/root/steps/4", "out", "").doc;
    const onDoc = vi.fn<Edit>();
    const host = mount(doc, "/root/steps/4", { onDoc });
    await click(buttonOf(host, "Add a question")!);
    expect(onDoc.mock.calls[0]![0]).toEqual(setField(setSchema(doc, "Verdict_2", QUESTION).doc, "/root/steps/4", "out", "Verdict_2").doc);
  });
  it("makes the schema an out names that its workflow lacks, under that id", async () => {
    const doc = setField(allKinds, "/root/steps/6", "out", "Kept").doc;
    const onDoc = vi.fn<Edit>();
    const host = mount(doc, "/root/steps/6", { onDoc });
    await click(buttonOf(host, "Add a question")!);
    const expected = setSchema(doc, "Kept", QUESTION);
    expect(onDoc.mock.calls).toEqual([[expected.doc, expected]]);
    expect(questionsShown(host, "Kept")).toEqual(["question"]);
  });
  it("takes a new id where another node names the missing one too, so the schema is this node's own to edit", async () => {
    const doc = setField(setField(allKinds, "/root/steps/6", "out", "Kept").doc, "/root/steps/4", "out", "Kept").doc;
    const onDoc = vi.fn<Edit>();
    const host = mount(doc, "/root/steps/4", { onDoc });
    await click(buttonOf(host, "Add a question")!);
    expect(onDoc.mock.calls[0]![0]).toEqual(setField(setSchema(doc, "Verdict_2", QUESTION).doc, "/root/steps/4", "out", "Verdict_2").doc);
    expect(questionsShown(host, "Verdict_2")).toEqual(["question"]);
  });
  it("makes the schema among a child workflow's own for a node inside it", async () => {
    const CHILD = "/root/steps/10/body";
    const doc = insert(allKinds, `${CHILD}/workflow/root`, "steps", 1, placeholderNode(allKinds, "judge")).doc;
    const path = `${CHILD}/workflow/root/steps/1`;
    const onDoc = vi.fn<Edit>();
    const host = mount(doc, path, { onDoc });
    await click(buttonOf(host, "Add a question")!);
    expect(onDoc.mock.calls[0]![0]).toEqual(setField(setSchema(doc, "Judge", QUESTION, CHILD).doc, path, "out", "Judge").doc);
    expect(questionsShown(host, "Judge")).toEqual(["question"]);
  });
  it("shows the edit's refusal on the out field and writes nothing", async () => {
    const doc = setField(allKinds, "/root/steps/4", "out", "__proto__").doc;
    let refused = "";
    try { setSchema(doc, "__proto__", QUESTION); } catch (error) { refused = (error as EditError).message; }
    expect(refused).not.toBe("");
    const onDoc = vi.fn<Edit>();
    const host = mount(doc, "/root/steps/4", { onDoc });
    await click(buttonOf(host, "Add a question")!);
    expect(onDoc).not.toHaveBeenCalled();
    expect(errorOf(host, "out")).toBe(refused);
  });
  it("gives a node that asks no questions an empty schema, then edits it as JSON", async () => {
    const doc = placed("agent");
    const onDoc = vi.fn<Edit>();
    const host = mount(doc, NEW, { onDoc });
    expect(buttonOf(host, "Add a question")).toBeNull();
    await click(buttonOf(host, "Add a schema")!);
    expect(onDoc).toHaveBeenCalledTimes(1);
    expect(onDoc.mock.calls[0]![0]).toEqual(setField(setSchema(doc, "Agent", SCHEMA).doc, NEW, "out", "Agent").doc);
    expect(JSON.parse(host.querySelector<HTMLTextAreaElement>('[data-schema="Agent"] [aria-label="Schema Agent"]')!.value)).toEqual(SCHEMA);
  });
  it("gives a call an open schema, so later steps still read the fields its tool returns (call.text, call.pages)", async () => {
    const doc = setField(setField(placed("call"), NEW, "via", "tool").doc, NEW, "tool", "pdf_pages").doc;
    const onDoc = vi.fn<Edit>();
    const host = mount(doc, NEW, { onDoc });
    await click(buttonOf(host, "Add a schema")!);
    const OPEN = { type: "object", additionalProperties: true, required: [], properties: {} };
    expect(onDoc.mock.calls[0]![0]).toEqual(setField(setSchema(doc, "Call", OPEN).doc, NEW, "out", "Call").doc);
    expect(JSON.parse(host.querySelector<HTMLTextAreaElement>('[data-schema="Call"] [aria-label="Schema Call"]')!.value)).toEqual(OPEN);
  });
  it("gives a tool call its tool's own output schema where the server serves one, and an open one where it serves none", async () => {
    const PAGES = { type: "object", required: ["pages", "text"], properties: { pages: { type: "array" }, text: { type: "string" } } };
    const served: NodeFormOptions["capabilities"] = { tools: [{ name: "pdf_pages", available: true, calls: true, output_schema: PAGES }, { name: "web_fetch", available: true, calls: true }] };
    const call = (tool: string) => setField(setField(placed("call"), NEW, "via", "tool").doc, NEW, "tool", tool).doc;
    const made = async (doc: WorkflowDocument) => {
      const onDoc = vi.fn<Edit>();
      const host = mount(doc, NEW, { onDoc, options: { capabilities: served } });
      await click(buttonOf(host, "Add a schema")!);
      drop(host);
      return (onDoc.mock.calls[0]![0].schemas as Record<string, unknown>).Call;
    };
    expect(await made(call("pdf_pages"))).toEqual(PAGES);
    expect(PAGES.properties.text).toEqual({ type: "string" });
    expect(await made(call("web_fetch"))).toEqual({ type: "object", additionalProperties: true, required: [], properties: {} });
  });
  it("offers no new schema read only, where the out names one, or for a shell call, whose result has a fixed shape", () => {
    const shut = mount(placed("judge"), NEW, { readOnly: true });
    expect(buttonOf(shut, "Add a question")).toBeNull();
    drop(shut);
    const named = mount(allKinds, "/root/steps/1");
    expect(buttonOf(named, "Add a schema")).toBeNull();
    expect(named.querySelector("[data-new-schema]")).toBeNull();
    drop(named);
    const shell = mount(setField(placed("call"), NEW, "via", "shell").doc, NEW);
    expect(fieldOf(shell, "out")).toBeTruthy();
    expect(shell.querySelector("[data-new-schema]")).toBeNull();
  });
});

describe("NodeForm, read only", () => {
  it("shows the node's values with no control to change them", () => {
    const host = mount(allKinds, "/root/steps/1", { readOnly: true });
    expect(host.querySelectorAll('input, textarea, select, [role="switch"], button[aria-haspopup="listbox"]')).toHaveLength(0);
    expect(fieldOf(host, "instructions").textContent).toContain("Research {topic}.");
    expect(fieldOf(host, "out").textContent).toContain("Notes");
    expect(fieldOf(host, "label").textContent).toContain("research");
    const picked = mount(allKinds, "/root/steps/4", { readOnly: true });
    expect(fieldOf(picked, "state").textContent).toContain('"text": "{topic}"');
  });
});

describe("NodeForm, the server's issues", () => {
  const issues: NodeFormIssue[] = [
    { path: "/root/steps/1/instructions", code: "PLACEHOLDER_UNRESOLVED", message: "{topik} names nothing in the state." },
    { path: "/root/steps/1", code: "STATE_PATH_UNPRODUCED", message: "Nothing before this node writes notes." },
    { path: "/root/steps/4/state/text", code: "PLACEHOLDER_UNRESOLVED", message: "{topik} names nothing." },
  ];
  it("draws an issue on the field its path is in, and one about the node above the fields", () => {
    const host = mount(allKinds, "/root/steps/1", { issues });
    expect(fieldOf(host, "instructions").textContent).toContain("{topik} names nothing in the state.");
    expect(fieldOf(host, "label").textContent).not.toContain("{topik}");
    expect(host.querySelector("[data-node-issues]")?.textContent).toContain("Nothing before this node writes notes.");
    expect(host.textContent).not.toContain("{topik} names nothing.");
  });
  it("draws an issue below a field's value on that field", () => {
    const host = mount(allKinds, "/root/steps/4", { issues });
    expect(fieldOf(host, "state").textContent).toContain("{topik} names nothing.");
    expect(host.querySelector("[data-node-issues]")).toBeNull();
  });
  it("leaves a child's issue to the child's form", () => {
    const host = mount(allKinds, "/root", { issues });
    expect(host.textContent).not.toContain("{topik}");
    expect(host.textContent).not.toContain("Nothing before this node");
  });
});

// The form's own field, input and switch are copies of the console's, so that the views import nothing of its; a copy that
// drifts makes one page draw two kinds of field.
describe("the workflow views' own fields", () => {
  const markup = (element: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(element);
  it("draw as the console's do", () => {
    for (const props of [{}, { fieldSize: "sm" as const, placeholder: "p", className: "x" }, { bare: true, readOnly: true }]) {
      expect(markup(createElement(Input, props))).toBe(markup(createElement(ConsoleInput, props)));
      expect(markup(createElement(Textarea, props))).toBe(markup(createElement(ConsoleTextarea, props)));
    }
    for (const props of [{ label: "Name", children: "c" }, { label: "Name", required: true, note: "n", hint: "h", error: "e", warning: "w", children: "c" }, { label: "Group", group: true, children: "c" }]) {
      expect(markup(createElement(Field, props))).toBe(markup(createElement(ConsoleField, props)));
    }
    expect(markup(createElement(Field, { label: "Name", required: true, error: "e", children: createElement(Input) }))).toBe(markup(createElement(ConsoleField, { label: "Name", required: true, error: "e", children: createElement(ConsoleInput) })));
    for (const props of [{ checked: true, onChange: () => {} }, { checked: false, onChange: () => {}, label: "On", busy: true }, { checked: false, onChange: () => {}, disabled: true, labelledBy: "x" }]) {
      expect(markup(createElement(Switch, props))).toBe(markup(createElement(ConsoleSwitch, props)));
    }
    for (const props of [{ label: "read", value: "read", checked: true, onChange: () => {} }, { label: "browser", note: "Needs a key.", disabled: true, checked: false, onChange: () => {} }]) {
      expect(markup(createElement(Checkbox, props))).toBe(markup(createElement(ConsoleCheckbox, props)));
    }
  });
});

describe("the workflow views' own picker", () => {
  /** The options a picker's open list draws, their generated ids made alike. */
  async function drawnOptions(element: ReactElement) {
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(element));
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')!.click(); });
    for (let i = 0; i < 4; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    const html = [...document.querySelectorAll('[role="option"]')].map((option) => option.outerHTML.replace(/(id|aria-describedby)="[^"]*"/g, '$1=""'));
    drop(host);
    return html;
  }
  it("draws a choice's description, and a choice that cannot be picked, as the console's does", async () => {
    const props = { label: "provider", value: "jev", onChange: () => {}, options: [{ value: "jev", label: "jev" }, { value: "parallel", label: "parallel", description: "Needs a key.", disabled: true }, { value: "openrouter", label: "openrouter", description: "Through a gateway." }] };
    const own = await drawnOptions(createElement(Picker, props));
    expect(own).toHaveLength(3);
    expect(own).toEqual(await drawnOptions(createElement(ConsolePicker, props)));
  });
});

describe("NodeForm, a node's state", () => {
  const CHECK = "/root/steps/1";
  const keysOf = (host: Element) => [...fieldOf(host, "state").querySelectorAll<HTMLInputElement>("input[aria-label^='input name ']")].map((input) => input.value);
  const valueOf = (host: Element, key: string) => picker(fieldOf(host, "state"), `${key} value`);
  const typedOf = (host: Element, key: string) => labelled(host, `${key} value, typed`) as HTMLTextAreaElement | null;
  const stateOf = (doc: WorkflowDocument, path: string) => at(doc, path).state as Record<string, unknown>;
  // A judge in a map's body, as the canvas builds one: the input's documents, each read on its own.
  const mapped = {
    v: 2, name: "mapped",
    schemas: { In: { type: "object", required: ["documents"], properties: { documents: { type: "array", items: { type: "string" } } } }, Out: { type: "array" },
      Answer: { type: "object", additionalProperties: false, required: ["fine"], properties: { fine: { type: "boolean", description: "Is the document fine?" } } } },
    input: { schemaId: "In" }, output: { schemaId: "Out", path: "verdicts" },
    root: { node: "chain", steps: [{ node: "map", label: "each", itemsPath: "documents", as: "verdicts", body: { node: "judge", label: "read", state: { document: "" }, out: "Answer", as: "verdict" } }] },
  } as unknown as WorkflowDocument;
  const BODY = "/root/steps/0/body";

  it("draws each key as a row: a name picked, a value off the list typed, a value that is not text as JSON, and writes nothing", async () => {
    const onDoc = vi.fn<Edit>();
    const doc = setField(keyed, CHECK, "state", { ...stateOf(keyed, CHECK), n: 3 }).doc;
    const host = mount(doc, CHECK, { onDoc });
    expect(keysOf(host)).toEqual(["text", "whole", "quoted", "n"]);
    expect(valueOf(host, "whole")!.getAttribute("data-value")).toBe("{draft}");
    // A path into a name its schema lists is picked; words with a placeholder in them are kept as typed, under Other.
    expect([valueOf(host, "text")!.getAttribute("data-value"), typedOf(host, "text")]).toEqual(["{draft.summary}", null]);
    expect(typedOf(host, "quoted")!.value).toBe("About {state.draft.summary}.");
    expect([valueOf(host, "n")!.getAttribute("data-value"), (labelled(host, "n value, JSON") as HTMLTextAreaElement).value]).toEqual(["#", "3"]);
    expect((await optionsOf(valueOf(host, "whole")!)).map((option) => option.value)).toEqual([...completions(doc, CHECK, "state", "", true).map(({ name }) => `{${name}}`), "*", "#"]);
    for (const control of fieldOf(host, "state").querySelectorAll("input, textarea")) await leave(control);
    expect(onDoc).not.toHaveBeenCalled();
    drop(host);
    // Every node of the corpus with a state, drawn and left: nothing written.
    for (const corpus of [allKinds, keyed, artifact, mapped]) for (const { path, node } of nodesOf(corpus)) {
      if (node.state === undefined) continue;
      const each = mount(corpus, path, { onDoc });
      for (const control of fieldOf(each, "state").querySelectorAll("input, textarea")) await leave(control);
      drop(each);
    }
    expect(onDoc).not.toHaveBeenCalled();
  });
  it("picks a name for a key: one edit of the field, every other key and value as it was, in its order", async () => {
    const onDoc = vi.fn<Edit>();
    const host = mount(keyed, CHECK, { onDoc });
    await pick(valueOf(host, "whole")!, "{topic}");
    const expected = setField(keyed, CHECK, "state", { text: "{draft.summary}", whole: "{topic}", quoted: "About {state.draft.summary}." });
    expect(onDoc.mock.calls).toEqual([[expected.doc, expected]]);
    expect(JSON.stringify(stateOf(onDoc.mock.calls[0]![0], CHECK))).toBe('{"text":"{draft.summary}","whole":"{topic}","quoted":"About {state.draft.summary}."}');
    // A name picked for a value typed before: the box goes.
    await pick(valueOf(host, "text")!, "{draft}");
    expect(typedOf(host, "text")).toBeNull();
    expect(stateOf(onDoc.mock.calls[1]![0], CHECK).text).toBe("{draft}");
  });
  it("types any other value under Other, completing an open placeholder, and keeps a name nothing sets", async () => {
    const onDoc = vi.fn<Edit>();
    const host = mount(keyed, CHECK, { onDoc });
    await pick(valueOf(host, "whole")!, "*");
    const box = typedOf(host, "whole")!;
    expect([box.value, document.activeElement]).toEqual(["{draft}", box]);
    await type(box, "{to");
    expect([...document.querySelectorAll('[role="listbox"] [role="option"]')].map((option) => option.getAttribute("data-value"))).toEqual(["topic"]);
    await type(box, "{draft.summary?}");
    await enter(box);
    expect(stateOf(onDoc.mock.calls[0]![0], CHECK).whole).toBe("{draft.summary?}");
    await type(typedOf(host, "whole")!, "{nowhere}");
    await leave(typedOf(host, "whole")!);
    expect(stateOf(onDoc.mock.calls[1]![0], CHECK).whole).toBe("{nowhere}");
    expect(fieldOf(host, "state").querySelector("[data-unset]")?.textContent).toContain("“nowhere”");
    expect(typedOf(host, "whole")!.value).toBe("{nowhere}");
  });
  it("keeps a value that is not text as JSON, refuses text that is not JSON there, and keeps a value's line breaks", async () => {
    const onDoc = vi.fn<Edit>();
    const host = mount(setField(keyed, CHECK, "state", { n: 3, o: { a: "{topic}" }, lines: "first\nsecond" }).doc, CHECK, { onDoc });
    const json = (key: string) => labelled(host, `${key} value, JSON`) as HTMLTextAreaElement;
    // A typed value keeps its line breaks: Shift with Enter breaks the line, Enter writes it.
    expect(typedOf(host, "lines")!.value).toBe("first\nsecond");
    await type(typedOf(host, "lines")!, "first\nsecond\nthird");
    await act(async () => { typedOf(host, "lines")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true })); });
    expect(onDoc).not.toHaveBeenCalled();
    await enter(typedOf(host, "lines")!);
    expect(json("o").value).toBe('{"a":"{topic}"}');
    await type(json("n"), "{");
    await leave(json("n"));
    expect([onDoc.mock.calls.length, errorOf(host, "state")]).toEqual([1, expect.stringMatching(/^Not JSON/)]);
    await type(json("n"), "[4]");
    await leave(json("n"));
    expect([stateOf(onDoc.mock.calls[1]![0], CHECK), errorOf(host, "state")]).toEqual([{ n: [4], o: { a: "{topic}" }, lines: "first\nsecond\nthird" }, null]);
    // An object typed as text; a text value turned JSON, and back to a name.
    await pick(valueOf(host, "o")!, "*");
    expect(typedOf(host, "o")!.value).toBe('{"a":"{topic}"}');
    await pick(valueOf(host, "lines")!, "#");
    await type(json("lines"), "true");
    await enter(json("lines"));
    await pick(valueOf(host, "lines")!, "{topic}");
    expect([stateOf(onDoc.mock.calls[2]![0], CHECK).lines, stateOf(onDoc.mock.calls[3]![0], CHECK).lines, json("lines")]).toEqual([true, "{topic}", null]);
  });
  it("renames a key in its place, refuses one the state has, and adds and removes keys", async () => {
    const onDoc = vi.fn<Edit>();
    const host = mount(keyed, CHECK, { onDoc });
    const key = (name: string) => labelled(host, `input name ${name}`) as HTMLInputElement;
    // Enter on a rename keeps the keyboard on the key, in its place, with its value.
    await act(async () => key("whole").focus());
    await type(key("whole"), "all");
    await enter(key("whole"));
    expect(JSON.stringify(stateOf(onDoc.mock.calls[0]![0], CHECK))).toBe('{"text":"{draft.summary}","all":"{draft}","quoted":"About {state.draft.summary}."}');
    expect(document.activeElement).toBe(key("all"));
    // A key the state has is refused and stays typed through another row's removal.
    await type(key("text"), "quoted");
    await leave(key("text"));
    expect(errorOf(host, "state")).toContain("“quoted”");
    expect(onDoc).toHaveBeenCalledTimes(1);
    await press(labelled(host, "Remove all"));
    expect(keysOf(host)).toEqual(["quoted", "quoted"]);
    await act(async () => { key("text").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(keysOf(host)).toEqual(["text", "quoted"]);
    // Tab from a renamed key lands on its value; a rename left for elsewhere leaves the keyboard there.
    await act(async () => key("quoted").focus());
    await type(key("quoted"), "q");
    await act(async () => valueOf(host, "quoted")!.focus());
    expect(document.activeElement).toBe(valueOf(host, "q"));
    await act(async () => key("q").focus());
    await type(key("q"), "quote");
    await act(async () => key("text").focus());
    expect(keysOf(host)).toEqual(["text", "quote"]);
    expect(document.activeElement).toBe(key("text"));
    // A key added takes the name of that key where one is set, else is empty until a value is picked; Enter goes to it.
    await press(buttonNamed(host, "Add an input"));
    await act(async () => labelled(host, "new input name")!.focus());
    await type(labelled(host, "new input name") as HTMLInputElement, "topic");
    await enter(labelled(host, "new input name")!);
    expect(stateOf(onDoc.mock.calls.at(-1)![0], CHECK)).toEqual({ text: "{draft.summary}", quote: "About {state.draft.summary}.", topic: "{topic}" });
    expect(document.activeElement).toBe(valueOf(host, "topic"));
    await press(buttonNamed(host, "Add an input"));
    await type(labelled(host, "new input name") as HTMLInputElement, "q");
    await enter(labelled(host, "new input name")!);
    expect(stateOf(onDoc.mock.calls.at(-1)![0], CHECK).q).toBe("");
    expect(valueOf(host, "q")!.getAttribute("data-value")).toBe("");
    // A name freed by a rename and added again gets a row of its own.
    await type(key("q"), "r");
    await leave(key("q"));
    await press(buttonNamed(host, "Add an input"));
    await type(labelled(host, "new input name") as HTMLInputElement, "q");
    await enter(labelled(host, "new input name")!);
    expect(keysOf(host)).toEqual(["text", "quote", "topic", "r", "q"]);
    // Each removal is one edit, and the last leaves the state empty: it gives the node nothing, never the whole state.
    for (const name of ["text", "quote", "topic", "r", "q"]) await press(labelled(host, `Remove ${name}`));
    expect(stateOf(onDoc.mock.calls.at(-1)![0], CHECK)).toEqual({});
    drop(host);
    // Reading nothing and reading the whole workflow state are two: the last key removed gives the first, and the second
    // is its own action, removing the field, which a node given nothing with no state (a sift) does not offer.
    const agent = mount(setField(allKinds, "/root/steps/1", "state", { a: "{topic}" }).doc, "/root/steps/1", { onDoc });
    const said = () => fieldOf(agent, "state").querySelector("[data-state-note]")?.textContent;
    await press(labelled(agent, "Remove a"));
    expect([stateOf(onDoc.mock.calls.at(-1)![0], "/root/steps/1"), said()]).toEqual([{}, "Reads nothing."]);
    await press(buttonNamed(agent, "Use all available inputs"));
    expect([stateOf(onDoc.mock.calls.at(-1)![0], "/root/steps/1"), said(), buttonNamed(agent, "Use all available inputs")]).toEqual([undefined, "Uses all workflow inputs and earlier results.", null]);
    await press(buttonNamed(agent, "Add an input"));
    await act(async () => labelled(agent, "new input name")!.focus());
    await type(labelled(agent, "new input name") as HTMLInputElement, "topic");
    await enter(labelled(agent, "new input name")!);
    expect(stateOf(onDoc.mock.calls.at(-1)![0], "/root/steps/1")).toEqual({ topic: "{topic}" });
    drop(agent);
    expect(buttonNamed(mount(setField(allKinds, "/root/steps/6", "state", { a: "{topic}" }).doc, "/root/steps/6"), "Use all available inputs")).toBeNull();
  });
  it("names the step that sets a value by its label, with its path only where another step has the same label", () => {
    const code = (label: string, as: string) => ({ node: "code", label, code: "s => 1", as });
    const said = (...labels: [string, string]) => completions({ v: 2, name: "n", schemas: {}, root: { node: "chain", steps: [
      code(labels[0], "a"), code(labels[1], "b"), { node: "agent", label: "read", instructions: "Read." }] } } as unknown as WorkflowDocument, "/root/steps/2", "state", "").map(({ from }) => from);
    expect(said("Add up lines", "Sum")).toEqual(["Add up lines", "Sum"]);
    expect(said("Sum", "Sum")).toEqual(["Sum (/root/steps/0)", "Sum (/root/steps/1)"]);
  });
  it("leaves out a name no placeholder can hold: a code step's label with spaces in it", async () => {
    const doc = insert(allKinds, "/root", "steps", 1, placeholderNode(allKinds, "code")).doc;
    const labelled = setField(setField(doc, "/root/steps/1", "code", "s => 3").doc, "/root/steps/1", "label", "Add up lines").doc;
    const reader = "/root/steps/7";
    expect(completions(labelled, reader, "state", "").map(({ name }) => name)).toContain("Add up lines");
    expect(placeholderCompletions(labelled, reader, "state", "").map(({ name }) => name)).toEqual(
      completions(labelled, reader, "state", "").map(({ name }) => name).filter((name) => name !== "Add up lines"));
  });
  it("offers a map body's item and its place, and writes the name picked as its placeholder", async () => {
    // What the server's check makes of these documents (an import of the validator would pull typebox into the console)
    // is probed outside the console: see the pull request.
    const onDoc = vi.fn<Edit>();
    const host = mount(mapped, BODY, { onDoc });
    const options = await optionsOf(valueOf(host, "document")!);
    expect(options.map((option) => option.value)).toEqual([...completions(mapped, BODY, "state", "", true).map(({ name }) => `{${name}}`), "*", "#"]);
    expect(options.map((option) => option.value)).toEqual(expect.arrayContaining(["{documents}", "{item}", "{item_index}"]));
    expect(options.find((option) => option.value === "{item}")?.text).toContain("The item this node is on");
    expect(options.find((option) => option.value === "{item_index}")?.text).toContain("The place of the item this node is on, from 0");
    await pick(valueOf(host, "document")!, "{item}");
    const expected = setField(mapped, BODY, "state", { document: "{item}" });
    expect(onDoc.mock.calls).toEqual([[expected.doc, expected]]);
  });
  // A call on each document, then a judge reading what it returned: the fields of the call's out schema are picked.
  const PAGES = { type: "object", required: ["pages", "text"], properties: { pages: { type: "array", items: { type: "object", properties: { page: { type: "integer" }, image: { type: "string" } } } }, text: { type: "string" } } };
  const paged = {
    ...mapped,
    schemas: { ...(mapped.schemas as Record<string, unknown>), Call: PAGES },
    root: { node: "chain", steps: [{ node: "map", label: "each", itemsPath: "documents", as: "verdicts", body: { node: "chain", steps: [
      { node: "call", label: "call", via: "tool", tool: "pdf_pages", args: { path: "{item}" }, as: "call", out: "Call", deadline_s: 60 },
      { node: "judge", label: "read", state: { text: "", page: "{call.pages.0.image}" }, out: "Answer", as: "verdict" },
    ] } }] },
  } as unknown as WorkflowDocument;
  const READ = "/root/steps/0/body/steps/1";
  it("offers the fields of an earlier node's out schema, a list's first item among them, and writes the path picked", async () => {
    const onDoc = vi.fn<Edit>();
    const host = mount(paged, READ, { onDoc });
    const values = (await optionsOf(valueOf(host, "text")!)).map((option) => option.value);
    expect(values).toEqual(expect.arrayContaining(["{call}", "{call.text}", "{call.pages}", "{call.pages.0}", "{call.pages.0.image}", "{call.pages.0.page}", "{documents.0}"]));
    expect(values.indexOf("{call.text}")).toBeGreaterThan(values.indexOf("{call}"));
    // A path the schema lists is picked, not typed under Other.
    expect([valueOf(host, "page")!.getAttribute("data-value"), typedOf(host, "page")]).toEqual(["{call.pages.0.image}", null]);
    await pick(valueOf(host, "text")!, "{call.text}");
    const expected = setField(paged, READ, "state", { text: "{call.text}", page: "{call.pages.0.image}" });
    expect(onDoc.mock.calls).toEqual([[expected.doc, expected]]);
  });
  it("completes a typed placeholder with paths only once a . is typed, saying each one's type", () => {
    expect(completions(paged, READ, "state", "ca").map(({ name }) => name)).toEqual(["call"]);
    expect(completions(paged, READ, "state", "call.p")).toEqual([
      { name: "call.pages", from: "array, in call" },
      { name: "call.pages.0", from: "object, in call" },
      { name: "call.pages.0.page", from: "integer, in call" },
      { name: "call.pages.0.image", from: "string, in call" },
    ]);
    // A writer whose out names no schema of the workflow gives no paths.
    expect(completions(setField(paged, "/root/steps/0/body/steps/0", "out", "Nope").doc, READ, "state", "call.")).toEqual([]);
  });
  it("reads a name as its last write leaves it, follows a schema's references, and lists no property a path cannot name", () => {
    const names = (doc: WorkflowDocument) => completions(doc, READ, "state", "call.").map(({ name }) => name);
    // The input has a `call` of its own; the call node's write replaces it.
    const shadowed = { ...paged, schemas: { ...(paged.schemas as Record<string, unknown>), In: { type: "object", properties: { documents: { type: "array", items: { type: "string" } }, call: { type: "object", properties: { old: { type: "string" } } } } } } } as unknown as WorkflowDocument;
    expect(names(shadowed)).toContain("call.text");
    expect(names(shadowed)).not.toContain("call.old");
    // A page by reference: an inline definition, and a schema of the workflow.
    const referenced = (pages: Record<string, unknown>, more: Record<string, unknown> = {}) => ({ ...paged, schemas: { ...(paged.schemas as Record<string, unknown>), ...more, Call: { type: "object", ...pages } } }) as unknown as WorkflowDocument;
    expect(names(referenced({ definitions: { Page: { type: "object", properties: { image: { type: "string" } } } }, properties: { pages: { type: "array", items: { $ref: "#/definitions/Page" } } } }))).toEqual(["call.pages", "call.pages.0", "call.pages.0.image"]);
    expect(names(referenced({ properties: { page: { $ref: "#/definitions/Page" } } }, { Page: { type: "object", properties: { image: { type: "string" } } } }))).toEqual(["call.page", "call.page.image"]);
    // A name with a hyphen or a dot is no path; a schema of many properties gives 60 paths at most.
    expect(names(referenced({ properties: { "first-name": { type: "string" }, "a.b": { type: "string" }, ok: { type: "string" } } }))).toEqual(["call.ok"]);
    const wide = Object.fromEntries(Array.from({ length: 30 }, (_, n) => [`f${n}`, { type: "object", properties: Object.fromEntries(Array.from({ length: 30 }, (_, m) => [`g${m}`, { type: "string" }])) }]));
    expect(names(referenced({ properties: wide }))).toHaveLength(60);
  });
  it("edits a decision node's images as rows, a token and the image it names picked among the paths, and offers each token to its state", async () => {
    const onDoc = vi.fn<Edit>();
    const host = mount(paged, READ, { onDoc });
    const images = fieldOf(host, "images");
    expect([images.getAttribute("data-choice"), images.querySelector("textarea")]).toEqual(["images", null]);
    await press(buttonNamed(images, "Add an image"));
    await act(async () => labelled(images, "new image token")!.focus());
    await type(labelled(images, "new image token") as HTMLInputElement, "page_1");
    await enter(labelled(images, "new image token")!);
    let next = setField(paged, READ, "images", { page_1: "" });
    expect(onDoc.mock.calls.at(-1)).toEqual([next.doc, next]);
    const image = picker(fieldOf(host, "images"), "page_1 image")!;
    const offered = (await optionsOf(image)).map((option) => option.value);
    expect(offered).toEqual(expect.arrayContaining(["{call.pages.0.image}", "*"]));
    expect(offered).not.toContain("#");
    await pick(image, "{call.pages.0.image}");
    next = setField(next.doc, READ, "images", { page_1: "{call.pages.0.image}" });
    expect(onDoc.mock.calls.at(-1)).toEqual([next.doc, next]);
    // The token is a value the node's state can hold as it is, where the image belongs.
    const page = valueOf(host, "page")!;
    expect((await optionsOf(page)).find((option) => option.value === '"page_1')?.text).toContain("The image page_1");
    await pick(valueOf(host, "page")!, '"page_1');
    next = setField(next.doc, READ, "state", { text: "", page: "page_1" });
    expect(onDoc.mock.calls.at(-1)).toEqual([next.doc, next]);
    expect(wordsOf(valueOf(host, "page"))).toBe("page_1");
    expect(typedOf(host, "page")).toBeNull();
    // The last image removed removes the field, which takes no empty map.
    await press(labelled(fieldOf(host, "images"), "Remove page_1"));
    next = setField(next.doc, READ, "images", undefined);
    expect(onDoc.mock.calls.at(-1)).toEqual([next.doc, next]);
    drop(host);
    // A token that is the picker's own value for Other… or JSON… is still a token picked, and written as it is.
    const starred = mount(setField(paged, READ, "images", { "*": "{call.pages.0.image}", "#": "{call.pages.0.image}" }).doc, READ, { onDoc });
    for (const token of ["*", "#"]) {
      await pick(picker(fieldOf(starred, "state"), "page value")!, `"${token}`);
      expect((at(onDoc.mock.calls.at(-1)![0], READ).state as Record<string, unknown>).page).toBe(token);
      expect(wordsOf(picker(fieldOf(starred, "state"), "page value"))).toBe(token);
    }
    drop(starred);
  });
});

describe("the node form's stories", () => {
  it("each draws its node's fields, the issues it is given among them", () => {
    const drawn = Object.entries(stories).filter(([name]) => name !== "default").map(([name, story]) => [name, renderToStaticMarkup((story as { render: (...args: never[]) => ReactElement }).render())] as const);
    expect(drawn.length).toBeGreaterThan(5);
    for (const [name, html] of drawn) expect(html, name).toContain("data-field=");
    expect(Object.fromEntries(drawn).WithIssues).toContain("{cert.txt} names nothing in the state.");
    expect(Object.fromEntries(drawn).WithIssues).toContain("data-node-issues");
    expect(Object.fromEntries(drawn).JudgeFromPalette).toContain("Add a question");
  });
});

describe("conditions and required fields in the step panel", () => {
  const gate = "/root/steps/12";
  it("shows a new decision's format and reveals a configured agent's advanced issue", () => {
    const next = insert(allKinds, "/root", "steps", 1, placeholderNode(allKinds, "decide"));
    const host = mount(next.doc, "/root/steps/1");
    expect(fieldOf(host, "out").closest("details")).toBeNull();
    drop(host);
    const agent = mount(allKinds, "/root/steps/1", { issues: [{ path: "/root/steps/1/out", message: "Choose a format" }] });
    const out = fieldOf(agent, "out");
    expect(out.closest("details")?.open).toBe(true);
    expect(out.contains(document.activeElement)).toBe(true);
  });

  it("opens a late advanced issue without taking the field being edited", () => {
    const at = { initial: allKinds, path: "/root/steps/1", onDoc: vi.fn<Edit>() };
    const host = mount(at.initial, at.path, at);
    const label = textControl(host, "label");
    act(() => label.focus());
    act(() => root!.render(createElement(Host, { ...at, issues: [{ path: "/root/steps/1/out", message: "Choose a format" }] })));
    expect(fieldOf(host, "out").closest("details")?.open).toBe(true);
    expect(document.activeElement).toBe(label);
  });

  it("offers a loop the field its own code step returns, with no warning", async () => {
    const host = mount(allKinds, "/root/steps/11");
    const until = fieldOf(host, "until");
    expect(until.querySelector("[data-unset]")).toBeNull();
    const field = picker(until, "Field")!;
    expect(field.getAttribute("data-value")).toBe("flag");
    const offered = (await optionsOf(field)).map((option) => option.value);
    expect(offered).toContain("flag");
    expect(offered).not.toContain("tick");
  });

  it("does not add a rule to an existing sift, even on blur", async () => {
    const onDoc = vi.fn<Edit>();
    const original = JSON.stringify(allKinds);
    const host = mount(allKinds, "/root/steps/6", { onDoc });
    expect(fieldOf(host, "keep").closest("details")).toBeNull();
    expect(fieldOf(host, "keep").textContent).toContain("Without a keep rule");
    await leave(textControl(host, "keep"));
    expect(onDoc).not.toHaveBeenCalled();
    expect(JSON.stringify(allKinds)).toBe(original);
  });

  it.each([
    { predicate: "field_true", path: "" },
    { predicate: "field_equals", path: "", value: "" },
    { predicate: "in", path: "", values: [""] },
    { predicate: "count_gte", path: "", n: 1 },
    { predicate: "gte", path: "", n: 1 },
    { predicate: "lt", path: "", n: 1 },
    { predicate: "empty", path: "" },
    { predicate: "no_new_items", key: "" },
    { predicate: "field_type", path: "", type: "string" },
    { predicate: "quote_missing", path: "", pages: [""] },
    { predicate: "not", of: { predicate: "field_true", path: "" } },
    { predicate: "ask", instructions: "" },
  ])("writes the fields for $predicate and drops the old rule's fields", async expected => {
    const base = setField(allKinds, gate, "when", { predicate: "" }).doc;
    const onDoc = vi.fn<Edit>();
    const host = mount(base, gate, { onDoc });
    const when = fieldOf(host, "when");
    await pick(picker(when, "Condition")!, expected.predicate);
    expect(at(onDoc.mock.calls[0]![0], gate).when).toEqual(expected);
    if ("path" in expected || "key" in expected) {
      await pick(picker(when, "Field")!, "topic");
      expect(at(onDoc.mock.lastCall![0], gate).when).toEqual({ ...expected, ["key" in expected ? "key" : "path"]: "topic" });
    }
    await press(buttonNamed(when, "JSON"));
    expect(JSON.parse(textControl(host, "when").value)).toEqual(at(onDoc.mock.lastCall![0], gate).when);
  });

  it("builds a loop threshold and edits a typed comparison without coercing it to text", async () => {
    const path = "/root/steps/11";
    const onDoc = vi.fn<Edit>();
    const host = mount(allKinds, path, { onDoc });
    const until = fieldOf(host, "until");
    await pick(picker(until, "Condition")!, "gte");
    const number = until.querySelector<HTMLInputElement>("input")!;
    const edits = onDoc.mock.calls.length;
    await type(number, "-");
    expect(number.value).toBe("-");
    await type(number, "2.5e");
    expect(number.value).toBe("2.5e");
    await leave(number);
    expect(onDoc.mock.calls).toHaveLength(edits);
    expect(errorOf(host, "until")).toContain("takes a number");
    await press(buttonNamed(until, "JSON"));
    expect(document.activeElement).toBe(number);
    expect(number.value).toBe("2.5e");
    await type(number, "2.5e0");
    await enter(number);
    expect(at(onDoc.mock.lastCall![0], path).until).toEqual({ predicate: "gte", path: "", n: 2.5 });
    await pick(picker(until, "Condition")!, "field_equals");
    await pick(picker(until, "Value type")!, "number");
    const scalar = until.querySelector<HTMLInputElement>("input")!;
    await type(scalar, "-");
    expect(scalar.value).toBe("-");
    await type(scalar, "-1e2");
    await leave(scalar);
    expect(at(onDoc.mock.lastCall![0], path).until).toEqual({ predicate: "field_equals", path: "", value: -100 });
    await pick(picker(until, "Value type")!, "boolean");
    await pick(picker(until, "Value")!, "false");
    expect(at(onDoc.mock.lastCall![0], path).until).toEqual({ predicate: "field_equals", path: "", value: false });
  });

  it("keeps an unfinished number with its value when another row is removed", async () => {
    const rule = { predicate: "in", path: "topic", values: [1, 2, 3] };
    const doc = setField(allKinds, gate, "when", rule).doc;
    const onDoc = vi.fn<Edit>();
    const when = fieldOf(mount(doc, gate, { onDoc }), "when");
    const numbers = () => [...when.querySelectorAll<HTMLInputElement>("input[inputmode=decimal]")];
    const second = numbers()[1]!;
    await type(second, "2e");
    await leave(second);
    await press(buttonNamed(when, "Remove value"));
    expect(numbers().map(input => input.value)).toEqual(["2e", "3"]);
    await type(second, "2e1");
    await enter(second);
    expect(at(onDoc.mock.lastCall![0], gate).when).toEqual({ ...rule, values: [20, 3] });
  });

  it("offers a poll only the paths into its result that the server's check accepts, a list's items among them", async () => {
    const path = "/root/steps/0";
    const Job = { type: "object", properties: { state: { type: "string" }, page: { $ref: "#/definitions/Page" }, pages: { type: "array", items: { $ref: "#/definitions/Page" } } } };
    const Page = { type: "object", properties: { ready: { type: "boolean" } } };
    const doc = { v: 2, name: "poll", schemas: { Job, Page }, output: { schemaId: "Job", path: "job" }, root: { node: "chain", steps: [
      { node: "call", label: "job", via: "tool", tool: "jobs.get", out: "Job", as: "job", deadline_s: 5, poll: { until: { predicate: "field_true", path: "" }, interval_s: 1, deadline_s: 5 } },
    ] } } as WorkflowDocument;
    const offered = (await optionsOf(picker(fieldOf(mount(doc, path), "poll"), "Field")!)).map((option) => option.value);
    expect(offered).toEqual(expect.arrayContaining(["state", "page.ready", "pages.0.ready"]));
    expect(offered.filter((name) => name && name !== "$other" && resultPathMissing(Job, name))).toEqual([]);
  });
  it("keeps both poll tests mechanical and preserves the interval and deadline", async () => {
    const path = "/root/steps/1";
    const call = { node: "call", label: "fetch", via: "tool", tool: "fetch", as: "result", out: "Verdict", deadline_s: 60 };
    const doc = insert(allKinds, "/root", "steps", 1, call).doc;
    const onDoc = vi.fn<Edit>();
    const field = fieldOf(mount(doc, path, { onDoc }), "poll");
    await press(buttonNamed(field, "Check repeatedly"));
    const controls = field.querySelectorAll<HTMLButtonElement>('button[aria-label="Condition"]');
    expect(controls).toHaveLength(2);
    for (const control of controls) expect((await optionsOf(control)).map(o => o.value)).not.toContain("ask");
    await pick(controls[0]!, "empty");
    await pick(controls[1]!, "lt");
    expect(at(onDoc.mock.lastCall![0], path).poll).toEqual({
      until: { predicate: "empty", path: "" }, fail_when: { predicate: "lt", path: "", n: 1 }, interval_s: 1, deadline_s: 60,
    });
  });

  it("preserves untouched predicates and offers mechanical checks alone within not", async () => {
    const doc = setField(allKinds, gate, "when", { predicate: "not", of: { predicate: "field_true", path: "seen" } }).doc;
    const onDoc = vi.fn<Edit>();
    const host = mount(doc, gate, { onDoc });
    const when = fieldOf(host, "when");
    const nested = when.querySelectorAll<HTMLButtonElement>('button[aria-label="Condition"]')[1]!;
    expect((await optionsOf(nested)).map(o => o.value)).not.toContain("ask");
    await press(buttonNamed(when, "JSON"));
    await leave(textControl(host, "when"));
    await press(buttonNamed(when, "Use controls"));
    expect(onDoc).not.toHaveBeenCalled();
  });
});

describe("an app's tools on a node", () => {
  const GMAIL = "mcp:gmail/SEND_EMAIL";
  const DRIVE = "mcp:drive/FIND_FILE";
  const doc: WorkflowDocument = {
    v: 2, name: "apps", schemas: { In: { type: "object", properties: { to: { type: "string" } } }, Out: { type: "object", properties: {} } }, input: { schemaId: "In" }, output: { schemaId: "Out", path: "sent" },
    root: { node: "chain", steps: [
      { node: "agent", label: "look", instructions: "Look.", tools: [DRIVE], out: "Out", as: "found" },
      { node: "call", label: "send", via: "tool", tool: GMAIL, args: { to: "{to}" }, out: "Out", as: "sent", deadline_s: 30 },
    ] },
  } as unknown as WorkflowDocument;
  // What a host hands on: the server's own tools, the app's tools it knows by their titles, and its own way to find one.
  const options: NodeFormOptions = {
    capabilities: {
      tools: [{ name: "web_fetch", available: true, calls: true }, { name: GMAIL, title: "Send email", blurb: "Gmail", available: true, calls: true, input_schema: { type: "object", required: ["to"], properties: { to: { type: "string" } } } }],
      workflows: { node_tools: ["web_fetch", GMAIL] },
    },
    findTool: ({ named, onPick }) => createElement("button", { type: "button", "data-find": named.join(","), onClick: () => onPick("mcp:slack/POST") }, "Find an app's tool"),
  };

  it("reads by its title and its app, never its address; one the host does not know says its server", () => {
    const call = mount(doc, "/root/steps/1", { options });
    expect(fieldOf(call, "tool").textContent).toContain("Send email");
    expect(fieldOf(call, "tool").textContent).not.toContain("SEND_EMAIL");
    expect(fieldOf(call, "args").getAttribute("data-choice"), "its arguments are fields").toBe("args");
    drop(call);
    const look = mount(doc, "/root/steps/0", { options });
    const words = fieldOf(look, "tools").textContent;
    expect(words).toContain("Send email");
    expect(words).toContain("FIND_FILE");
    expect(words).toContain("A tool of the MCP server drive.");
    expect(words).not.toContain("Not a tool this server lets a node name.");
  });

  it("is found with the host's own control: added to an agent node's tools once, and made a call node's one tool", async () => {
    let last = doc;
    const onDoc: Edit = (next) => { last = next; };
    const look = mount(doc, "/root/steps/0", { options, onDoc });
    expect(fieldOf(look, "tools").querySelector("[data-find]")!.getAttribute("data-find")).toBe(DRIVE);
    await press(buttonNamed(fieldOf(look, "tools"), "Find an app's tool"));
    await press(buttonNamed(fieldOf(look, "tools"), "Find an app's tool"));
    expect(at(last, "/root/steps/0").tools).toEqual([DRIVE, "mcp:slack/POST"]);
    drop(look);
    const call = mount(doc, "/root/steps/1", { options, onDoc });
    await press(buttonNamed(fieldOf(call, "tool"), "Find an app's tool"));
    expect(at(last, "/root/steps/1").tool).toBe("mcp:slack/POST");
    drop(call);
    expect(mount(doc, "/root/steps/1", { options, readOnly: true }).querySelector("[data-find]"), "none in a form that only shows").toBeNull();
  });
});
