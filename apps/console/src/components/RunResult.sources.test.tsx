import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RunResult } from "@/components/RunResult";
import type { Run } from "@/lib/v2";

// A report that cites its sources (the `kyb` template's shape, or a Markdown report with its own list): each source with
// a web address is a link, `[Sn]` in the text leads to source n, and the report is drawn once. The text comes from models
// and fetched pages: an address becomes a link only when it is http or https, and a citation never carries one.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot> | undefined;
const scrolled = vi.fn();
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; scrolled.mockReset(); });

const schema = { type: "object", properties: { report_markdown: { type: "string", contentMediaType: "text/markdown" } } };
const sources = [
  { id: "S1", url: "https://registry.example/company/01234567", title: "Company record" },
  { id: "S2", url: "input: a list handed in", title: "The list in the message" },
  { id: "S3", url: "http://news.example/story?a=1&b=2", title: "A story" },
];

function draw(result: unknown, kind = "agentic", outputSchema?: unknown) {
  Element.prototype.scrollIntoView = function (this: Element) { scrolled(this); };
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const run = { kind, status: "completed", result } as unknown as Run;
  act(() => root!.render(createElement(RunResult, { run, rows: [], schema: outputSchema })));
  const cites = (label: string) => [...host.querySelectorAll("button")].filter((b) => b.textContent === label);
  const click = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); });
  const links = () => [...host.querySelectorAll("a[href]")].map((a) => a.getAttribute("href"));
  const times = (words: string) => host.textContent!.split(words).length - 1;
  return { host, cites, click, links, times };
}

describe("a report's sources", () => {
  it("each with an http or https address is a link that opens in a new tab; any other address stays text", () => {
    const page = draw({ output: { sources } }, "agentic", schema);
    expect(page.links()).toEqual([sources[0]!.url, sources[2]!.url]);
    for (const a of page.host.querySelectorAll("a")) {
      expect(a.getAttribute("target")).toBe("_blank");
      expect(a.getAttribute("rel")).toBe("noopener noreferrer");
    }
    expect(page.host.textContent).toContain("input: a list handed in");
  });

  it("are links in a workflow's output too, beside its report", () => {
    const page = draw({ final_answer: "# Findings\n\nIt is registered [S1].", output: { count: 3, sources } }, "workflow");
    expect(page.links()).toEqual([sources[0]!.url, sources[2]!.url]);
    page.click(page.cites("[S1]")[0]!);
    expect(scrolled.mock.calls[0]![0].textContent).toContain("Company record");
    expect(page.host.textContent).toContain('"count": 3');
    expect(page.times("Company record")).toBe(1);
  });
});

describe("a citation in a report", () => {
  it("leads to its source, in a Markdown field and in a plain one", () => {
    const page = draw({ output: { note: "Named in the footer [S3].", report_markdown: "It is **active** [S1], and on no list [S2, S3].", sources } }, "agentic", schema);
    expect(page.cites("S1")).toHaveLength(0);
    for (const [label, at, title] of [["[S1]", 0, "Company record"], ["S2", 0, "The list in the message"], ["S3", 0, "A story"], ["[S3]", 0, "A story"]] as const) {
      scrolled.mockReset();
      const cite = page.cites(label)[at];
      expect(cite, label).toBeTruthy();
      page.click(cite!);
      expect(scrolled, label).toHaveBeenCalledTimes(1);
      const target = scrolled.mock.calls[0]![0] as HTMLElement;
      expect(target.textContent, label).toContain(title);
      expect(document.activeElement, label).toBe(target);
    }
  });

  it("leads to the line of a Markdown report's own list, whose entry is no citation", () => {
    const page = draw({ final_answer: "It is active [S1] and named [S2].\n\n## Sources\n\n- [S1] Record https://registry.example/1\n- [S2] Story https://news.example/2" });
    expect(page.cites("[S1]")).toHaveLength(1);
    page.click(page.cites("[S2]")[0]!);
    expect(scrolled.mock.calls[0]![0].textContent).toContain("https://news.example/2");
    expect(scrolled.mock.calls[0]![0].textContent).not.toContain("https://registry.example/1");
  });

  it("leads to a source written as a Markdown link definition, alone, in a run of them, or right under a paragraph", () => {
    const page = draw({ final_answer: "Active [S1], named [S2].\n\nSources:\n[S1]: https://registry.example/1 \"Record\"\n[S2]: https://news.example/2\n\n[S3]: https://site.example/3\n\n```\n[S1]: https://code.example/\n```" });
    expect(page.links()).toEqual(["https://registry.example/1", "https://news.example/2", "https://site.example/3"]);
    expect(page.host.querySelector("pre")!.textContent).toBe("[S1]: https://code.example/\n");
    page.click(page.cites("[S2]")[0]!);
    const target = scrolled.mock.calls[0]![0] as HTMLElement;
    expect(target.textContent).toContain("https://news.example/2");
    expect(target.textContent).not.toContain("https://registry.example/1");
    expect(page.cites("[S2]")).toHaveLength(1);
  });

  it("takes a source's own line alone, not the list under it, and says where it leads", () => {
    const page = draw({ final_answer: "Active [S1].\n\n- S1: https://registry.example/1\n  - read twice" });
    page.click(page.cites("[S1]")[0]!);
    expect(scrolled.mock.calls[0]![0].textContent).not.toContain("read twice");
    expect(page.cites("[S1]")[0]!.getAttribute("aria-label")).toBe("Go to source S1");
  });

  it("leads to its source in the raw JSON too, when the reader shows the record that way", () => {
    const record = { note: "a \"sources\": [ in words", nested: { sources: [{ id: "S2", url: "https://other.example/" }] }, sources: [...sources, "a plain one"] };
    const page = draw({ final_answer: `Active [S1], in the news [S3].\n\n\`\`\`json\n${JSON.stringify(record)}\n\`\`\`` });
    page.click([...page.host.querySelectorAll("button")].find((b) => b.textContent === "Show raw JSON")!);
    expect(page.host.querySelector("pre")!.textContent).toBe(JSON.stringify(record, null, 2));
    for (const [label, own, other] of [["[S1]", "Company record", "A story"], ["[S3]", "A story", "Company record"]] as const) {
      scrolled.mockReset();
      page.click(page.cites(label)[0]!);
      expect(scrolled, label).toHaveBeenCalledTimes(1);
      const target = scrolled.mock.calls[0]![0] as HTMLElement;
      expect(target.textContent, label).toContain(own);
      expect(target.textContent, label).not.toContain(other);
      expect(document.activeElement, label).toBe(target);
    }
  });

  it("stays text when the report has no such source, in code, and inside a link", () => {
    const page = draw({ output: { report_markdown: "Unknown [S9]. Code `[S1]`. A [link [S1]](https://site.example/).", sources } }, "agentic", schema);
    expect(page.host.querySelectorAll("button[data-cites]")).toHaveLength(0);
    expect(page.host.textContent).toContain("Unknown [S9].");
  });

  it("does not leave the page: a citation carries no address and changes no route", () => {
    const page = draw({ output: { report_markdown: "Active [S1].", sources } }, "agentic", schema);
    const before = location.href;
    const cite = page.cites("[S1]")[0]!;
    expect(cite.tagName).toBe("BUTTON");
    expect(cite.hasAttribute("href")).toBe(false);
    page.click(cite);
    expect(location.href).toBe(before);
  });
});

describe("an unsafe address in a report", () => {
  const bad = ["javascript:alert(1)", " JaVaScRiPt:alert(1)", "java\nscript:alert(1)", "data:text/html,<script>alert(1)</script>", "vbscript:x", "//host.example/x", "https://", "https://ok.example/ and more"];
  it("of a source is never a link, and its markup is text", () => {
    const page = draw({ output: { sources: [...bad.map((url, i) => ({ id: `S${i + 1}`, url, title: "<img src=x onerror=alert(1)>" }))] } }, "agentic", schema);
    expect(page.links()).toEqual([]);
    expect(page.host.querySelectorAll("img, script")).toHaveLength(0);
    expect(page.host.textContent).toContain("<img src=x onerror=alert(1)>");
  });

  it("in the text is never a link, and no script or handler reaches the page", () => {
    const text = "Read [this](javascript:alert(1)) [S1].\n\n<a href=\"javascript:alert(1)\">or this</a> <img src=x onerror=alert(1)> <script>alert(1)</script>\n\n<b data-source=\"S1\" onclick=\"alert(1)\">me</b>";
    const page = draw({ output: { report_markdown: text, sources } }, "agentic", schema);
    expect(page.links().filter((h) => !/^https?:/.test(h!))).toEqual([]);
    expect(page.host.querySelectorAll("script, [onerror], [onclick]")).toHaveLength(0);
    // The report's own markup can't stand in for a source.
    page.click(page.cites("[S1]")[0]!);
    expect(scrolled.mock.calls[0]![0].textContent).toContain("Company record");
  });
});

describe("a report's content", () => {
  const report = "# Findings\n\nThe company is active and on no list.";
  it("is drawn once when a workflow's answer is its output as JSON", () => {
    const output = { verdict: "proceed with care", sources };
    const page = draw({ final_answer: `\`\`\`json\n${JSON.stringify(output, null, 2)}\n\`\`\``, output }, "workflow");
    expect(page.times("proceed with care")).toBe(1);
  });

  it("keeps its Markdown when a workflow's answer is its output as JSON", () => {
    const output = { verdict: "proceed", report_markdown: `${report}\n\n| Check | Result |\n| --- | --- |\n| Registry | [active](https://registry.example/1) [S1] |`, sources };
    const page = draw({ final_answer: JSON.stringify(output), output }, "workflow");
    expect(page.host.querySelector("h1")?.textContent).toBe("Findings");
    expect(page.host.querySelectorAll("table")).toHaveLength(1);
    expect(page.links()).toContain("https://registry.example/1");
    expect(page.times("The company is active and on no list.")).toBe(1);
    expect(page.times("proceed")).toBe(1);
    page.click(page.cites("[S1]")[0]!);
    expect(scrolled.mock.calls[0]![0].textContent).toContain("Company record");
  });

  it("is drawn once when the record an answer ends in carries the words before it", () => {
    const page = draw({ final_answer: `${report}\n\n\`\`\`json\n${JSON.stringify({ verdict: "proceed", report })}\n\`\`\`` });
    expect(page.times("The company is active and on no list.")).toBe(1);
    expect(page.host.textContent).toContain("proceed");
  });

  it("keeps a short field that says the same as the words before it: its label is news", () => {
    const answer = `Approved\n\n\`\`\`json\n${JSON.stringify({ status: "Approved", count: 1 })}\n\`\`\``;
    const page = draw({ final_answer: answer });
    expect(page.times("Approved")).toBe(2);
    act(() => root!.unmount());
    expect(draw({ final_answer: answer, output: { state: "Approved" } }, "workflow").host.textContent).toContain('"state": "Approved"');
  });

  it("stays whole when the output says something else", () => {
    const page = draw({ final_answer: JSON.stringify({ verdict: "proceed" }), output: { verdict: "escalate" } }, "workflow");
    expect(page.host.textContent).toContain("proceed");
    expect(page.host.textContent).toContain("escalate");
  });
});
