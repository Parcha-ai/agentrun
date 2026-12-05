import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkflowRunDialog } from "./WorkflowRunDialog";
import type { Agent } from "@/lib/agentForm";
import type { Client } from "@/lib/client";
import type { Sample } from "@/lib/templateSamples";
import type { Upload, UploadedFile } from "@/lib/uploads";
import { pick, picker } from "@/test/picker";
import batchText from "../../../../packages/serve/templates/document-review-batch/batch.workflow.json?raw";
import certificateText from "../../../../packages/serve/templates/certificate-check/certificate.workflow.json?raw";

// A workflow's Run dialog: the files attached to it land in the run's inputs/ (at inputs/<name>, a name taken already
// suffixed), and their paths go into the input's list-of-paths field: the one there is, or the one the person picks
// when there are several. With none, the dialog says where the files land.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => { act(() => root?.unmount()); root = undefined; document.body.innerHTML = ""; });

const strings = { type: "array", items: { type: "string" } };
const workflowWith = (properties: Record<string, unknown>, example: Record<string, unknown>) => ({
  input: { schemaId: "Input" },
  schemas: { Input: { type: "object", properties, examples: [example] } },
});

function open(workflow: unknown, more: Record<string, unknown> = {}) {
  const pending: { name: string; resolve: (f: UploadedFile) => void; reject: (e: Error) => void }[] = [];
  const upload: Upload = (file) => new Promise((resolve, reject) => { pending.push({ name: file.name, resolve, reject }); });
  const startRun = vi.fn(async () => ({ status: 202, run: { run_id: "run_1" } }));
  const deleteUpload = vi.fn(async (_id: string) => "");
  const v2 = { startRun, deleteUpload } as unknown as Client;
  const agent = { agent_id: "wf", revision: "wf-r1", definition: { name: "Judge", workflow } } as unknown as Agent;
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(createElement(WorkflowRunDialog, { agent, v2, go: vi.fn(), onClose: vi.fn(), upload, ...more })));
  const input = () => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="The workflow\'s input, as JSON"]')!;
  const attach = async (...names: string[]) => {
    await act(async () => {
      const picker = document.querySelector<HTMLInputElement>('input[type="file"]')!;
      Object.defineProperty(picker, "files", { value: names.map((n) => new File(["%PDF"], n, { type: "application/pdf" })), configurable: true });
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
  };
  let n = 0;
  const sent = async (i: number) => {
    const p = pending[i]!;
    await act(async () => { p.resolve({ file_id: `file_${++n}`, path: p.name, size_bytes: 4, content_type: "application/pdf", sha256: "a".repeat(64), status: "ready" }); });
  };
  const refused = async (i: number) => { await act(async () => { pending[i]!.reject(new Error("the store is full")); }); };
  const text = () => document.body.textContent ?? "";
  const click = async (label: RegExp) => {
    const b = [...document.querySelectorAll<HTMLElement>("button")].find((x) => label.test((x.getAttribute("aria-label") ?? x.textContent ?? "").trim()));
    expect(b, `a control ${label}`).toBeTruthy();
    await act(async () => { b!.click(); });
  };
  return { input, attach, sent, refused, text, click, startRun, pending, deleteUpload };
}

describe("WorkflowRunDialog", () => {
  it("puts each attached file's path, as the run will find it, in the input's one list of paths, and starts with it", async () => {
    const page = open(workflowWith({ task: { type: "string" }, documents: strings }, { task: "Check it.", documents: [] }));
    await page.attach("coi.pdf", "coi.pdf");
    await page.sent(0);
    await page.sent(1);
    expect(JSON.parse(page.input().value)).toEqual({ task: "Check it.", documents: ["inputs/coi.pdf", "inputs/coi-2.pdf"] });
    expect(page.text()).toContain("inputs/coi.pdf");
    await page.click(/^Start run$/);
    expect(page.startRun).toHaveBeenCalledWith("wf", { input: { task: "Check it.", documents: ["inputs/coi.pdf", "inputs/coi-2.pdf"] }, revision: "wf-r1", file_ids: ["file_1", "file_2"] }, expect.any(String));
  });

  it("keeps what the person typed in the field, and takes a removed file's path out", async () => {
    const page = open(workflowWith({ documents: strings }, { documents: ["https://example.com/a.pdf"] }));
    await page.attach("a.pdf", "b.pdf", "message.md");
    await page.sent(0);
    await page.sent(1);
    await page.sent(2);
    expect(JSON.parse(page.input().value).documents).toEqual(["https://example.com/a.pdf", "inputs/a.pdf", "inputs/b.pdf", "inputs/message-2.md"]);
    await page.click(/^Remove a\.pdf$/);
    await act(async () => { await Promise.resolve(); });
    expect(JSON.parse(page.input().value).documents).toEqual(["https://example.com/a.pdf", "inputs/b.pdf", "inputs/message-2.md"]);
  });

  it("asks which field takes the paths when the input has several lists of paths, and fills the one picked", async () => {
    const page = open(workflowWith({ documents: strings, tags: strings }, { documents: [], tags: [] }));
    await page.attach("a.pdf");
    await page.sent(0);
    expect(JSON.parse(page.input().value)).toEqual({ documents: [], tags: [] });
    await pick(picker(document, "Field for the files' paths")!, "documents");
    expect(JSON.parse(page.input().value)).toEqual({ documents: ["inputs/a.pdf"], tags: [] });
  });

  it("leaves the example as it is until a file is sent, a null list included", async () => {
    const page = open(workflowWith({ documents: { type: ["array", "null"], items: { type: "string" } } }, { documents: null }));
    expect(page.input().value).toBe(JSON.stringify({ documents: null }, null, 2));
    await page.attach("a\nb.pdf");
    await page.sent(0);
    expect(JSON.parse(page.input().value)).toEqual({ documents: ["inputs/a\nb.pdf"] });
  });

  it("says where the files land when the input has no list of paths", async () => {
    const page = open(workflowWith({ company: { type: "string" } }, { company: "Acme" }));
    await page.attach("a.pdf");
    await page.sent(0);
    expect(JSON.parse(page.input().value)).toEqual({ company: "Acme" });
    expect(page.text()).toContain("The run finds them at inputs/a.pdf");
  });

  it("runs on a template's sample: its input, its files fetched and attached in order, their paths in the input; another sample takes their place", async () => {
    const samples: Sample[] = [
      { name: "clean", title: "A clean packet", files: [{ path: "samples/coi.pdf", size: 4 }, { path: "samples/bank.pdf", size: 4 }], input: { company: "Acme", documents: ["inputs/coi.pdf", "inputs/bank.pdf"] } },
      { name: "altered", title: "An altered certificate", files: [{ path: "samples/forged.pdf", size: 4 }], input: { company: "Acme", documents: ["inputs/forged.pdf"] } },
    ];
    const fetched: string[] = [];
    const fetchSample = vi.fn(async (template: string, path: string) => { fetched.push(`${template}:${path}`); return new File(["%PDF"], path.slice("samples/".length), { type: "application/pdf" }); });
    const page = open(workflowWith({ company: { type: "string" }, documents: strings }, { company: "", documents: [] }), { samples: { template: "kyb-docs", list: samples }, fetchSample });
    expect(page.text()).toContain("as the template serves them now");
    await pick(picker(document, "Sample")!, "clean");
    expect(fetched).toEqual(["kyb-docs:samples/coi.pdf", "kyb-docs:samples/bank.pdf"]);
    expect(page.pending.map((x) => x.name)).toEqual(["coi.pdf", "bank.pdf"]);
    await page.sent(1);
    await page.sent(0);
    expect(JSON.parse(page.input().value)).toEqual({ company: "Acme", documents: ["inputs/coi.pdf", "inputs/bank.pdf"] });
    await pick(picker(document, "Sample")!, "altered");
    expect(page.deleteUpload.mock.calls.map((c) => c[0]).sort()).toEqual(["file_1", "file_2"]);
    await page.sent(2);
    expect(JSON.parse(page.input().value)).toEqual({ company: "Acme", documents: ["inputs/forged.pdf"] });
    await page.click(/^Start run$/);
    expect(page.startRun).toHaveBeenCalledWith("wf", { input: { company: "Acme", documents: ["inputs/forged.pdf"] }, revision: "wf-r1", file_ids: ["file_3"] }, expect.any(String));
  });

  it("holds Start while a sample's files are on their way, lets None drop them unattached, and a replacing sample's files fit where the ones being removed were", async () => {
    const samples: Sample[] = [
      { name: "two", title: "Two files", files: [{ path: "samples/a.pdf", size: 4 }, { path: "samples/b.pdf", size: 4 }], input: { documents: ["inputs/a.pdf", "inputs/b.pdf"] } },
      { name: "one", title: "One file", files: [{ path: "samples/c.pdf", size: 4 }], input: { documents: ["inputs/c.pdf"] } },
    ];
    const held: (() => void)[] = [];
    const fetchSample = (_t: string, path: string) => new Promise<File>((resolve) => { held.push(() => resolve(new File(["%PDF"], path.slice(8)))); });
    const page = open(workflowWith({ documents: strings }, { documents: [] }), { samples: { template: "t", list: samples }, fetchSample, limits: { max_files_per_run: 2, max_upload_bytes: 1 << 20 } });
    page.deleteUpload.mockImplementation(() => new Promise(() => {}));
    const startButton = () => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "Start run")!;
    await pick(picker(document, "Sample")!, "two");
    expect(startButton().disabled).toBe(true);
    await pick(picker(document, "Sample")!, "");
    await act(async () => { held.splice(0).forEach((go) => go()); });
    expect(page.pending).toEqual([]);
    await pick(picker(document, "Sample")!, "two");
    await act(async () => { held.splice(0).forEach((go) => go()); });
    await page.sent(0);
    await page.sent(1);
    await pick(picker(document, "Sample")!, "one");
    await act(async () => { held.splice(0).forEach((go) => go()); });
    expect(page.pending.map((x) => x.name)).toEqual(["a.pdf", "b.pdf", "c.pdf"]);
    expect(page.text()).not.toContain("is not added");
  });

  it("holds Start while the files attached are more than a run takes: a replaced sample's file whose delete failed is back", async () => {
    const samples: Sample[] = [
      { name: "two", title: "Two files", files: [{ path: "samples/a.pdf", size: 4 }, { path: "samples/b.pdf", size: 4 }], input: { documents: ["inputs/a.pdf", "inputs/b.pdf"] } },
      { name: "one", title: "One file", files: [{ path: "samples/c.pdf", size: 4 }], input: { documents: ["inputs/c.pdf"] } },
    ];
    const fetchSample = async (_t: string, path: string) => new File(["%PDF"], path.slice(8));
    const page = open(workflowWith({ documents: strings }, { documents: [] }), { samples: { template: "t", list: samples }, fetchSample, limits: { max_files_per_run: 2, max_upload_bytes: 1 << 20 } });
    const failing: (() => void)[] = [];
    page.deleteUpload.mockImplementation(() => new Promise((_, reject) => { failing.push(() => reject(new Error("the store is not answering"))); }));
    await pick(picker(document, "Sample")!, "two");
    await page.sent(0);
    await page.sent(1);
    await pick(picker(document, "Sample")!, "one");
    await page.sent(2);
    await act(async () => { failing.splice(0).forEach((fail) => fail()); });
    const startButton = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "Start run")!;
    expect(startButton.disabled).toBe(true);
    expect(startButton.title).toContain("at most 2 files");
  });

  it("holds Start while a sample's file did not upload, or was removed: the run would miss it; None, or the sample again, lets it go", async () => {
    const samples: Sample[] = [
      { name: "two", title: "Two files", files: [{ path: "samples/a.pdf", size: 4 }, { path: "samples/b.pdf", size: 4 }], input: { documents: ["inputs/a.pdf", "inputs/b.pdf"] } },
    ];
    const fetchSample = async (_t: string, path: string) => new File(["%PDF"], path.slice(8));
    const page = open(workflowWith({ documents: strings }, { documents: [] }), { samples: { template: "t", list: samples }, fetchSample });
    const startButton = () => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "Start run")!;
    await pick(picker(document, "Sample")!, "two");
    await page.sent(0);
    await page.refused(1);
    expect(startButton().disabled).toBe(true);
    expect(page.text()).toContain("b.pdf is not attached");
    await pick(picker(document, "Sample")!, "two");
    await page.sent(2);
    await page.sent(3);
    expect(startButton().disabled).toBe(false);
    await page.click(/^Remove a\.pdf$/);
    expect(startButton().disabled).toBe(true);
    await pick(picker(document, "Sample")!, "");
    expect(startButton().disabled).toBe(false);
  });

  it("puts the attached files in place of the example's placeholder paths, other fields kept: certificate-check, one file", async () => {
    const page = open(JSON.parse(certificateText));
    expect(JSON.parse(page.input().value).documents).toEqual(["inputs/coi-bramblewick-tidal-instruments.pdf"]);
    await page.attach("acme-coi.pdf");
    await page.sent(0);
    expect(JSON.parse(page.input().value)).toEqual({ documents: ["inputs/acme-coi.pdf"], as_of: "2026-10-30" });
    await page.click(/^Start run$/);
    expect(page.startRun).toHaveBeenCalledWith("wf", { input: { documents: ["inputs/acme-coi.pdf"], as_of: "2026-10-30" }, revision: "wf-r1", file_ids: ["file_1"] }, expect.any(String));
  });

  it("puts the attached files in place of the example's placeholder paths: document-review-batch's twenty, three files", async () => {
    const page = open(JSON.parse(batchText));
    expect(JSON.parse(page.input().value).documents.length).toBeGreaterThan(3);
    await page.attach("a.pdf", "b.pdf", "c.pdf");
    await page.sent(0);
    await page.sent(1);
    await page.sent(2);
    const input = JSON.parse(page.input().value);
    expect(input.documents).toEqual(["inputs/a.pdf", "inputs/b.pdf", "inputs/c.pdf"]);
    expect(input.as_of).toBe("2026-10-30");
  });

  it("runs certificate-check's sample on its own files, its paths in the input and nothing else", async () => {
    const samples: Sample[] = [
      { name: "clean", title: "A clean Delaware certificate of incorporation", files: [{ path: "samples/coi-bramblewick-tidal-instruments.pdf", size: 4 }], input: { documents: ["inputs/coi-bramblewick-tidal-instruments.pdf"], as_of: "2026-10-30" } },
      { name: "altered", title: "White-out over the filing date", files: [{ path: "samples/coi-ashgrove-vireo-labs.pdf", size: 4 }], input: { documents: ["inputs/coi-ashgrove-vireo-labs.pdf"], as_of: "2026-10-30" } },
    ];
    const fetchSample = async (_t: string, path: string) => new File(["%PDF"], path.slice("samples/".length), { type: "application/pdf" });
    const page = open(JSON.parse(certificateText), { samples: { template: "certificate-check", list: samples }, fetchSample });
    await pick(picker(document, "Sample")!, "altered");
    await page.sent(0);
    expect(JSON.parse(page.input().value)).toEqual({ documents: ["inputs/coi-ashgrove-vireo-labs.pdf"], as_of: "2026-10-30" });
    await pick(picker(document, "Sample")!, "clean");
    await act(async () => { await Promise.resolve(); });
    await page.sent(1);
    expect(JSON.parse(page.input().value)).toEqual({ documents: ["inputs/coi-bramblewick-tidal-instruments.pdf"], as_of: "2026-10-30" });
  });
});
