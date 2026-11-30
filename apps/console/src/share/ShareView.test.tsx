import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { golden, HOME_ROOT } from "./fixtures/golden";
import { ShareView } from "./ShareView";
import { alreadyRedacted, publishCommand, placeOf, type ShareBundle } from "./bundle";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => { act(() => root?.unmount()); root = undefined; document.body.innerHTML = ""; });

const bundle: ShareBundle = golden;
const RESTORABLE = bundle.cuts.filter((c) => c.restorable);

function mount(props: Partial<Parameters<typeof ShareView>[0]> = {}) {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const onToggle = vi.fn();
  act(() => root!.render(createElement(ShareView, { bundle, preview: { runId: "run_golden", onToggle, pending: false }, ...props })));
  return { host, onToggle };
}
const tab = (host: HTMLElement, name: RegExp) => {
  const button = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) => name.test(b.textContent ?? ""));
  if (!button) throw new Error(`no tab ${name}`);
  act(() => button.click());
};

describe("ShareView over the golden bundle", () => {
  it("draws the run from the bundle alone: its title, agent, status, answer, steps and files, the omitted ones named", () => {
    const { host } = mount();
    const text = () => host.textContent ?? "";
    expect(host.querySelector("h1")?.textContent).toBe(bundle.run.title);
    expect(text()).toContain("Golden agent");
    expect(text()).toContain("Completed");
    // The Report: the run's final answer, as the export cut it.
    expect(text()).toContain(`Done. Mail [redacted:email] about ${HOME_ROOT}/<user>/work; key [redacted:sk-key].`);
    tab(host, /timeline/i);
    expect(text()).toContain("Connect with PGPASSWORD=[redacted:secret-assign] psql -h db");
    expect(text()).toContain("The host [redacted:private-ip] answered");
    tab(host, /files/i);
    expect(text()).toContain("out/notes.txt");
    expect(text()).toContain("out/report.md");
    expect(text()).toContain("out/shot.png");
    expect(text()).toMatch(/binary/i);
    // A file opens as text in the page, never as a page of its own: no link leaves it, no frame holds it.
    const open = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("out/report.md"))!;
    act(() => open.click());
    expect(host.querySelector("pre")?.textContent).toBe(bundle.files[1]!.content);
    expect(host.querySelector("iframe, a[href^='/'], a[href^='http']")).toBeNull();
  });

  it("draws every [redacted:…] marker as a chip, a dump's line count with it, the words kept as the bundle has them", () => {
    const { host } = mount();
    const panelChips = () => [...host.querySelector('[role="tabpanel"]')!.querySelectorAll(".redaction")].map((c) => c.textContent);
    expect(host.querySelector("h1 .redaction")?.textContent).toBe("[redacted:secret-assign]");
    tab(host, /timeline/i);
    const chips = panelChips();
    expect(chips).toContain("[redacted:secret-assign]");
    expect(chips).toContain("[redacted:env-dump 4 lines]");
    tab(host, /report/i);
    // A home's user is cut to `<user>`, which keeps the path's shape: plain text, not a chip (the cuts panel lists it).
    expect(panelChips()).toEqual(["[redacted:email]", "[redacted:sk-key]"]);
  });

  it("draws no image a run's answer names, whose bytes the bundle never carries: its words stand in, on the owner's preview and the host's page", () => {
    const answer = "See ![the shot](/v2/runs/run_golden/files/out/shot.png) and ![a chart](https://img.sample-host.zz/c.png).";
    const withImages = { ...bundle, run: { ...bundle.run, result: { ...(bundle.run.result as object), final_answer: answer } } } as ShareBundle;
    for (const preview of [true, false]) {
      const { host } = mount({ bundle: withImages, ...(preview ? {} : { preview: undefined }) });
      expect(host.querySelector("img")).toBeNull();
      expect(host.textContent).toContain("the shot");
      expect(host.textContent).toContain("a chart");
      act(() => root?.unmount());
      root = undefined;
      document.body.innerHTML = "";
    }
  });

  it("draws a marker in the agent's name, in the header, as a chip", () => {
    const { host } = mount({ bundle: { ...bundle, agent: { ...bundle.agent, name: "Agent of [redacted:email]" } } });
    expect(host.querySelector("header p.font-mono .redaction")?.textContent).toBe("[redacted:email]");
  });

  it("draws markers as chips in a failed run's error and in a JSON output, as everywhere else", () => {
    const failed = { ...bundle, run: { ...bundle.run, status: "failed", error: { code: "run_failed", message: "Could not mail [redacted:email]" }, result: { output: { contact: "[redacted:email]", count: 2 } } } } as ShareBundle;
    const { host } = mount({ bundle: failed });
    const chips = [...host.querySelector('[role="tabpanel"]')!.querySelectorAll(".redaction")].map((c) => c.textContent);
    expect(chips).toEqual(["[redacted:email]", "[redacted:email]"]);
  });

  it("lists the cuts by kind with their counts; a restore switch for each label or personal cut and for no other", () => {
    const { host } = mount();
    const panel = host.querySelector<HTMLElement>('[aria-label="Cuts"]')!;
    const group = (kind: string) => panel.querySelector<HTMLElement>(`[data-kind="${kind}"]`)!;
    const counts = Object.fromEntries([...panel.querySelectorAll<HTMLElement>("[data-kind]")].map((g) => [g.dataset.kind, Number(g.querySelector("[data-count]")?.textContent)]));
    expect(counts).toEqual({ personal: 13, label: 3, format: 9, held: 2, dump: 2 });
    const switches = [...panel.querySelectorAll<HTMLElement>('[role="switch"]')];
    expect(switches).toHaveLength(RESTORABLE.length);
    expect(switches.map((s) => s.closest<HTMLElement>("[data-cut]")!.dataset.cut).sort()).toEqual(RESTORABLE.map((c) => c.id).sort());
    for (const kind of ["format", "held", "dump"]) {
      expect(group(kind).querySelector('[role="switch"]'), kind).toBeNull();
      expect(group(kind).querySelectorAll("[data-locked]").length, kind).toBe(bundle.cuts.filter((c) => c.kind === kind).length);
    }
    expect(group("format").textContent).toContain("A known key format: never published.");
    expect(group("held").textContent).toContain("A value this server holds: never published.");
    expect(group("dump").textContent).toMatch(/dump: never published\./);
    // A cut says where it is and what it was, by its shape alone: never a value.
    expect(group("personal").textContent).toContain("email[32]");
    expect(group("personal").textContent).toContain("Timeline step 1");
  });

  it("each cut shows its pointer and span, and one value's cuts in a step's summary and text sit together", () => {
    const { host } = mount();
    const row = (id: string) => host.querySelector<HTMLElement>(`[data-cut="${id}"]`)!;
    expect(row("c_4bc2de29bab2912d").querySelector("[data-pointer]")?.textContent).toBe("/rows/3/summary 9–30");
    expect(row("c_2ee7ed2a38cba84e").querySelector("[data-pointer]")?.textContent).toBe("/rows/3/text 9–30");
    const personal = [...host.querySelectorAll<HTMLElement>('[data-kind="personal"] [data-cut]')].map((li) => li.dataset.cut);
    // Step 4's private address in its summary and its text, then its home folder in both: one value, then the next.
    const at = personal.indexOf("c_4bc2de29bab2912d");
    expect(personal.slice(at, at + 4)).toEqual(["c_4bc2de29bab2912d", "c_2ee7ed2a38cba84e", "c_12243d656f8c82d5", "c_3e45833dfce59dde"]);
  });

  it("a switch asks for its cut: on for a cut, off for a restored one", () => {
    const restored = { ...bundle, cuts: bundle.cuts.filter((c) => c.id !== "c_05af703d64842a4a"), restored: [{ id: "c_05af703d64842a4a", at: "/rows/0/summary", start: 71, end: 87, rule: "email", kind: "personal" as const }] };
    const { host, onToggle } = mount({ bundle: restored });
    const of = (id: string) => host.querySelector<HTMLButtonElement>(`[data-cut="${id}"] [role="switch"]`)!;
    expect(of("c_05af703d64842a4a").getAttribute("aria-checked")).toBe("true");
    act(() => of("c_05af703d64842a4a").click());
    expect(onToggle).toHaveBeenLastCalledWith("c_05af703d64842a4a", false);
    act(() => of("c_66ac6506a31fb0a3").click());
    expect(onToggle).toHaveBeenLastCalledWith("c_66ac6506a31fb0a3", true);
  });

  it("a bundle that marks a format, held or dump cut restorable still gets no switch for it", () => {
    const forged = { ...bundle, cuts: bundle.cuts.map((c) => ({ ...c, restorable: true })) };
    const { host } = mount({ bundle: forged });
    const switches = [...host.querySelectorAll<HTMLElement>('[role="switch"]')].map((s) => s.closest<HTMLElement>("[data-cut]")!.dataset.cut);
    expect(switches.sort()).toEqual(bundle.cuts.filter((c) => c.kind === "label" || c.kind === "personal").map((c) => c.id).sort());
  });

  it("the footer: nothing was sent, the bundle's sha256, and the exact command that publishes it", () => {
    const { host } = mount();
    const footer = host.querySelector("footer")!;
    expect(footer.textContent).toContain("Nothing was sent. This is the exact page a share host would show.");
    expect(footer.textContent).toContain(bundle.sha256);
    // No share host is named for the reader: the command takes the reader's own (no default host serves /r/ yet).
    expect(footer.textContent).toContain("Publish to your share host with");
    expect(footer.querySelector("code")?.textContent).toBe(`agentrun share run_golden --to <url> --expect ${bundle.sha256}`);
    // How the share host's token gets there, once: its own login entry, which no other command reads.
    expect(footer.textContent).toContain("agentrun login --share <url> < TOKEN_FILE");
    expect(footer.textContent).not.toContain("agentrun.ai");
    expect(footer.textContent).not.toContain("later beta");
  });

  it("without a preview (a share host's page) there is no cut panel and no command", () => {
    const { host } = mount({ preview: undefined });
    expect(host.querySelector('[aria-label="Cuts"]')).toBeNull();
    expect(host.querySelector('[role="switch"]')).toBeNull();
    expect(host.textContent).not.toContain("agentrun share");
    expect(host.querySelector("h1")?.textContent).toBe(bundle.run.title);
  });
});

describe("the cuts panel names what the run's stored text held redacted, first", () => {
  const said = (host: HTMLElement) => host.querySelector<HTMLElement>('[aria-label="Cuts"] p')!.textContent;
  // Values cut where the run was stored, before the export: [redacted] in a row's text and an omitted path. The export's
  // own [redacted:<rule>] form is a cut it counts, never one of these.
  const stored = (from: ShareBundle): ShareBundle => ({
    ...from,
    rows: from.rows.map((row, i) => (i === 0 ? { ...row, text: `key=[redacted] pw=[redacted] then [redacted:pg-password]` } : row)),
    omitted: [...from.omitted, { what: "file", path: "keys/[redacted].txt", why: "binary" }],
  });

  it("counts the [redacted] marks in the run's own parts alone, as serve's scrub --count and the CLI's share do", () => {
    // The golden run's two files were read through the run's own cut, so each holds one.
    expect(alreadyRedacted(bundle)).toBe(2);
    expect(alreadyRedacted(stored(bundle))).toBe(5);
    expect(alreadyRedacted({ ...bundle, files: [] })).toBe(0);
  });

  it("a bundle the export cut nothing more of says how many were cut before it, never that nothing needed a cut", () => {
    const { host } = mount({ bundle: stored({ ...bundle, files: [], cuts: [], restored: [] }) });
    expect(said(host)).toBe("3 already redacted where the run was stored; 0 new cuts.");
    expect(host.textContent).not.toContain("Nothing in this run needed a cut");
  });

  it("with cuts of its own, the stored ones come first and the export's are the new ones", () => {
    const { host } = mount();
    expect(said(host)).toBe(`2 already redacted where the run was stored; ${bundle.cuts.length} new values cut from this run. A switch exports it again with that value put back.`);
  });

  it("a run with nothing stored redacted reads as before", () => {
    const { host } = mount({ bundle: { ...bundle, files: [] } });
    expect(said(host)).toBe(`${bundle.cuts.length} values cut from this run. A switch exports it again with that value put back.`);
    act(() => root!.render(createElement(ShareView, { bundle: { ...bundle, files: [], cuts: [], restored: [] }, preview: { runId: "run_golden", onToggle: vi.fn(), pending: false } })));
    expect(said(host)).toBe("Nothing in this run needed a cut.");
  });
});

describe("the publish command and a cut's place", () => {
  it("names the run, the share host, the restored ids as the bundle lists them, and the sha256 to expect", () => {
    const restored = [{ id: "c_0000000000000002" }, { id: "c_0000000000000001" }] as ShareBundle["restored"];
    expect(publishCommand("run_1", { ...bundle, restored })).toBe(`agentrun share run_1 --to <url> --restore c_0000000000000002,c_0000000000000001 --expect ${bundle.sha256}`);
    expect(publishCommand("run_1", { ...bundle, restored: [] })).toBe(`agentrun share run_1 --to <url> --expect ${bundle.sha256}`);
  });

  it("says where a pointer is in words a person reads", () => {
    expect(placeOf("/rows/3/text", bundle)).toBe("Timeline step 4 · text");
    expect(placeOf("/run/title", bundle)).toBe("Run title");
    expect(placeOf("/run/result/final_answer", bundle)).toBe("Answer");
    expect(placeOf("/files/1/content", bundle)).toBe("out/report.md");
    expect(placeOf("/agent/name", bundle)).toBe("Agent name");
    expect(placeOf("/graph/nodes/a~1b/output", bundle)).toBe("Graph · nodes/a/b/output");
  });
});
