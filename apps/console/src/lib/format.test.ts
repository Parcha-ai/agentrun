import { afterEach, describe, expect, it, vi } from "vitest";
import { capDollars, chargeWords, clock, cost, costOfCap, markdown, runLabel, when } from "./format";
import type { Cost } from "./v2";
import unpriced from "../fixtures/run.working.working.1.json";

// A run's header says its cost beside its spend cap ("$0.0059 est. of $1.00"), so a raised cap shows; with no cap, the
// cost alone. A cost that is not one figure keeps its words, the cap after them.
describe("costOfCap", () => {
  const est = (usd: number | null): Cost => ({ usd, basis: "estimate", charge_state: null, cap_usd: null });
  it("says the cost of the cap, the cost as cost() says it", () => {
    expect(costOfCap(est(0.0059), 1)).toBe("$0.0059 est. of $1.00");
    expect(costOfCap(est(0.0059), 2.5)).toBe("$0.0059 est. of $2.50");
    expect(costOfCap({ usd: 0.42, basis: "charge", charge_state: null, cap_usd: null }, 1)).toBe("$0.42 of $1.00");
  });
  it("a reported cost is one figure too: of the cap", () => {
    expect(costOfCap({ usd: 0.0042, basis: "reported", charge_state: null, cap_usd: null }, 1)).toBe("$0.0042 reported of $1.00");
  });
  it("with no cap, the cost alone", () => {
    expect(costOfCap(est(0.0059), null)).toBe("$0.0059 est.");
    expect(costOfCap(est(0.0059), undefined)).toBe("$0.0059 est.");
  });
  it("an unknown cost keeps its word, the cap after it, never $0 of a cap", () => {
    expect(costOfCap(est(null), 1)).toBe("Unknown · cap $1.00");
    expect(costOfCap(null, 1)).toBe("Unknown · cap $1.00");
  });
  it("a cost worded already (a workflow run's totals) takes the cap the same way; a partial total, the cap after it", () => {
    expect(costOfCap(null, 1, { text: "$0.0123" })).toBe("$0.0123 of $1.00");
    expect(costOfCap(null, null, { text: "$0.0123" })).toBe("$0.0123");
    expect(costOfCap(null, 1, { text: "$0.0188 + 2 unknown" })).toBe("$0.0188 + 2 unknown · cap $1.00");
  });
  it("a cap finer than a cent reads as set, so a small raise shows", () => {
    expect(costOfCap(est(0.0059), 0.012)).toBe("$0.0059 est. of $0.012");
    expect(costOfCap(est(0.0059), 0.013)).toBe("$0.0059 est. of $0.013");
    expect(capDollars(1)).toBe("$1.00");
    expect(capDollars(2.5)).toBe("$2.50");
    expect(capDollars(0.0125)).toBe("$0.0125");
  });
});

// An unknown cost is never $0: the contract says "Null while unknown. A client shows null as unknown, never as $0."
describe("cost", () => {
  it("says nothing of a run that waits to begin and spent nothing yet, and all that is known of one that did", () => {
    const none = { usd: null, basis: "estimate", charge_state: null, cap_usd: null } as const;
    expect(cost(none, { queued: true })).toBe("");
    expect(costOfCap(none, 1, { queued: true })).toBe("cap $1.00");
    // The server says 0 of a run that made no request yet.
    expect(cost({ ...none, usd: 0 }, { queued: true })).toBe("");
    expect(cost({ ...none, usd: 0, free: true }, { queued: true })).toBe(cost({ ...none, usd: 0, free: true }));
    expect(cost({ ...none, usd: 0 })).toMatch(/^\$0/);
    expect(cost({ ...none, usd: 0.5 }, { queued: true })).toBe(cost({ ...none, usd: 0.5 }));
    expect(cost({ ...none, unknown: "booking_unread" }, { queued: true })).toBe("Unknown · cost not read");
  });
  it("reads a missing cost or a null usd as Unknown, never a zero", () => {
    expect(cost(null)).toBe("Unknown");
    expect(cost(undefined)).toBe("Unknown");
    expect(cost({ usd: null, basis: "estimate", charge_state: null, cap_usd: null })).toBe("Unknown");
    expect(cost({ usd: null, basis: "estimate", charge_state: null, cap_usd: null })).not.toMatch(/\$0/);
  });

  it("says why an ended run's cost is unknown when the server could not read it, never a zero", () => {
    const unread = { usd: null, basis: "unpriced", charge_state: null, cap_usd: null, unknown: "booking_unread" } as Cost;
    expect(cost(unread, { ended: true })).toBe("Unknown · cost not read");
    expect(costOfCap(unread, 1, { ended: true })).toBe("Unknown · cost not read · cap $1.00");
  });

  it("reads the recorded run whose cost is not known as Unknown", () => {
    const c = (unpriced as { body: { cost: Cost } }).body.cost;
    expect(c.usd).toBeNull();
    expect(cost(c)).toBe("Unknown");
  });

  it("marks a local estimate as one, and shows a real zero only when the server priced it zero", () => {
    expect(cost({ usd: 0.004043, basis: "estimate", charge_state: null, cap_usd: null })).toBe("$0.0040 est.");
    expect(cost({ usd: 1.5, basis: "estimate", charge_state: null, cap_usd: null })).toBe("$1.50 est.");
    expect(cost({ usd: 0, basis: "charge", charge_state: null, cap_usd: null })).toBe("$0.0000");
  });

  it("never rounds a cost the server priced above zero down to $0", () => {
    // A short run on a cheap model: $0.000043 is not $0.0000.
    expect(cost({ usd: 0.000043, basis: "estimate", charge_state: null, cap_usd: null })).toBe("<$0.0001 est.");
    expect(cost({ usd: 0.00004999, basis: "charge", charge_state: null, cap_usd: null })).toBe("<$0.0001");
    expect(cost({ usd: 0.0001, basis: "estimate", charge_state: null, cap_usd: null })).toBe("$0.0001 est.");
  });

  it("says est. for a local estimate and not for a cost the server reports otherwise", () => {
    expect(cost({ usd: 0.25, basis: "estimate", charge_state: null, cap_usd: null })).toContain("est.");
    expect(cost({ usd: 0.25, basis: "charge", charge_state: null, cap_usd: null })).not.toContain("est.");
  });
});

// A run whose every model request went to a free model (its known price $0 for every token) costs a known $0, and its
// cost says why, as its usage row does (the server's `free`). A $0 the server does not mark free, an unknown cost, and a
// paid cost read as before.
describe("a free model's cost", () => {
  const free: Cost = { usd: 0, basis: "estimate", charge_state: null, cap_usd: null, free: true };
  it("says $0 · free model, never $0.0000 est. and never Unknown", () => {
    expect(cost(free)).toBe("$0 · free model");
    expect(cost(free, { ended: true })).toBe("$0 · free model");
  });
  it("keeps its words beside a cap, the cap after them", () => {
    expect(costOfCap(free, 1)).toBe("$0 · free model · cap $1.00");
    expect(costOfCap(free, null)).toBe("$0 · free model");
  });
  it("a guard: only a known $0 the server marks free; an unknown cost and a paid one read as before", () => {
    expect(cost({ usd: 0, basis: "estimate", charge_state: null, cap_usd: null })).toBe("$0.0000 est.");
    expect(cost({ usd: null, basis: "estimate", charge_state: null, cap_usd: null, free: true } as Cost)).toBe("Unknown");
    expect(cost({ usd: 0.25, basis: "estimate", charge_state: null, cap_usd: null, free: true } as Cost)).toBe("$0.25 est.");
    expect(cost({ usd: null, basis: "estimate", charge_state: null, cap_usd: null, so_far_usd: 0, unpriced: 9 })).toBe("so far $0.00 est. · 9 not priced");
  });
});

// A run whose process ended mid-request, before any answer or usage, has that request booked at what its cap held for it
// (the server's `upper_bound`): the most the run can have cost, said "at most", never as the exact figure.
describe("a cost that is an upper bound", () => {
  const bound: Cost = { usd: 0.25, basis: "estimate", charge_state: null, cap_usd: null, upper_bound: true };
  it("says at most, on the run and on its usage row", () => {
    expect(cost(bound)).toBe("at most $0.25 est.");
    expect(cost(bound, { ended: true })).toBe("at most $0.25 est.");
    expect(costOfCap(bound, 1)).toBe("at most $0.25 est. of $1.00");
    expect(chargeWords({ usd: 0.25, upper_bound: true }, { ended: true })).toBe("at most $0.25");
  });
  it.each([
    [0.2349, "$0.24"],
    [0.00123, "$0.0013"],
    [0.00004, "$0.0001"],
    [0.00996, "$0.01"],
    [1.230000000001, "$1.24"],
    [1234.560000000001, "$1234.57"],
  ])("rounds %s up, so the figure is never below the bound", (usd, said) => {
    expect(cost({ ...bound, usd })).toBe(`at most ${said} est.`);
    expect(costOfCap({ ...bound, usd }, 1)).toBe(`at most ${said} est. of $1.00`);
    expect(chargeWords({ usd, upper_bound: true })).toBe(`at most ${said}`);
  });
  it.each([
    [0.25, "$0.25"],
    [0.07, "$0.07"],
    [0.29, "$0.29"],
    [1.1, "$1.10"],
    [0.1 + 0.2, "$0.30"],
  ])("a guard: %s already fits its places and stays", (usd, said) => {
    expect(chargeWords({ usd, upper_bound: true })).toBe(`at most ${said}`);
    expect(chargeWords({ usd })).toBe(said);
  });
  it("a guard: a cost the server does not mark reads as before", () => {
    expect(chargeWords({ usd: 0.2349 })).toBe("$0.23");
    expect(cost({ ...bound, upper_bound: undefined })).toBe("$0.25 est.");
    expect(chargeWords({ usd: 0.25 })).toBe("$0.25");
  });
});

describe("cost where a run is shown", () => {
  it("the run header shows a null cost as Unknown, never $0", async () => {
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { createElement } = await import("react");
    const { RunHeader } = await import("../components/RunHeader");
    const run = (unpriced as unknown as { body: Parameters<typeof RunHeader>[0]["run"] }).body;
    const html = renderToStaticMarkup(createElement(RunHeader, { run, agentName: "Meeting notes" }));
    expect(html).toContain("Unknown");
    expect(html).not.toMatch(/\$0(\.0+)?(?!\.\d*[1-9])/);
  });
  it("the run header shows a workflow run's graph cost when it is given, not the run record's", async () => {
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { createElement } = await import("react");
    const { RunHeader } = await import("../components/RunHeader");
    const run = { ...(unpriced as unknown as { body: Parameters<typeof RunHeader>[0]["run"] }).body, kind: "workflow" as const, cost: { usd: 0, basis: "estimate" } };
    const html = renderToStaticMarkup(createElement(RunHeader, { run: run as never, agentName: "Batch", costText: "$0.0188" }));
    expect(html).toContain("$0.0188");
    expect(html).not.toContain("est.");
  });
});

describe("markdown", () => {
  it("renders a run's Markdown with no script, no event handler and no javascript: link (it is shown as HTML)", () => {
    const html = markdown('<img src=x onerror=alert(1)><script>x</script>[a](javascript:alert(1)) **bold**');
    expect(html).not.toMatch(/onerror/i);
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/javascript:/i);
    expect(html).toContain("<strong>bold</strong>");
  });
});

describe("markdown with images off (a shared run's page)", () => {
  // A run's answer is model output and may hold raw HTML: with images off, nothing in it loads anything. An <img> is its
  // alt text; every other element or attribute the sanitizer keeps that would fetch a URL is gone.
  const loaders = [
    '<svg width="1" height="1"><image href="https://beacon.example/svg.png"></image></svg>',
    '<video poster="https://beacon.example/poster.png"></video>',
    '<input type="image" src="https://beacon.example/input.png">',
    '<table background="https://beacon.example/table.png"><tr><td background="https://beacon.example/cell.png">cell text</td></tr></table>',
    '<picture><source srcset="https://beacon.example/source.png"></picture>',
    '<audio src="https://beacon.example/a.mp3"></audio>',
    '<p style="background:url(https://beacon.example/style.png)">styled text</p>',
    '<img src="https://beacon.example/img.png" alt="the alt">',
  ];
  for (const html of loaders) {
    it(`fetches nothing: ${html.slice(0, 40)}`, () => {
      const out = markdown(`Before\n\n${html}\n\nAfter`, { paths: [], images: false });
      expect(out).not.toContain("beacon.example");
      expect(out).toContain("Before");
      expect(out).toContain("After");
    });
  }
  it("keeps the words: an image's alt text, a cell's and a paragraph's", () => {
    const out = markdown(loaders.join("\n\n"), { paths: [], images: false });
    for (const words of ["the alt", "cell text", "styled text"]) expect(out).toContain(words);
  });
  it("leaves the console's own markdown as it was (images on)", () => {
    expect(markdown('<img src="https://example.com/a.png" alt="a">')).toContain('src="https://example.com/a.png"');
  });
});

describe("cost in the runs list", () => {
  it("the runs list shows a null cost as Unknown, never $0", async () => {
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { createElement } = await import("react");
    const { RunsList } = await import("../components/RunsList");
    const run = (unpriced as unknown as { body: Parameters<typeof RunsList>[0]["runs"] extends (infer R)[] | null ? R : never }).body;
    const html = renderToStaticMarkup(createElement(RunsList, { runs: [run], agentName: () => "Meeting notes", onOpen: () => {} }));
    expect(html).toContain("Unknown");
    expect(html).not.toMatch(/\$0(\.0+)?(?!\.\d*[1-9])/);
  });
  it("the run header shows a workflow run's graph cost when it is given, not the run record's", async () => {
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { createElement } = await import("react");
    const { RunHeader } = await import("../components/RunHeader");
    const run = { ...(unpriced as unknown as { body: Parameters<typeof RunHeader>[0]["run"] }).body, kind: "workflow" as const, cost: { usd: 0, basis: "estimate" } };
    const html = renderToStaticMarkup(createElement(RunHeader, { run: run as never, agentName: "Batch", costText: "$0.0188" }));
    expect(html).toContain("$0.0188");
    expect(html).not.toContain("est.");
  });
});

describe("cost, by its basis", () => {
  it("an estimate reads est., a charge reads plainly", () => {
    expect(cost({ usd: 1.5, basis: "estimate", charge_state: null, cap_usd: null })).toBe("$1.50 est.");
    expect(cost({ usd: 1.5, basis: "charge", charge_state: null, cap_usd: null })).toBe("$1.50");
  });
});

// A cost the server can't give whole says what it knows (costsofar/1): the charges priced so far, and how many have no
// price. "Unknown" stays only when the server says neither.
describe("a cost known so far (so_far_usd, unpriced)", () => {
  const unknown = { usd: null, basis: null, charge_state: null, cap_usd: null } as unknown as Cost;
  it("says so far, and how many charges have no price, in place of Unknown", () => {
    expect(cost({ ...unknown, so_far_usd: 0.0123, unpriced: 1 })).toBe("so far $0.0123 · 1 not priced");
    expect(cost({ ...unknown, so_far_usd: 0.0123, unpriced: 3 })).toBe("so far $0.0123 · 3 not priced");
    expect(cost({ ...unknown, so_far_usd: 1.5, unpriced: 2 })).toBe("so far $1.50 · 2 not priced");
    // Up to four places under a dollar, as the usage row says it, with no zeros past the cents.
    expect([0.07, 0.012, 0.5, 0.00004, 0].map((usd) => cost({ ...unknown, so_far_usd: usd, unpriced: 1 }))).toEqual(
      ["so far $0.07 · 1 not priced", "so far $0.012 · 1 not priced", "so far $0.50 · 1 not priced", "so far <$0.0001 · 1 not priced", "so far $0.00 · 1 not priced"]);
  });
  it("an ended run's cost says what is known, never \"so far\"; a run still going keeps it", () => {
    const partial = { ...unknown, basis: "estimate", so_far_usd: 0.0084, unpriced: 1 } as Cost;
    expect(cost(partial, { ended: true })).toBe("$0.0084 est. known · 1 not priced");
    expect(cost({ ...unknown, so_far_usd: 0.0123, unpriced: 2 }, { ended: true })).toBe("$0.0123 known · 2 not priced");
    expect(cost(partial, { ended: false })).toBe("so far $0.0084 est. · 1 not priced");
    expect(cost(partial)).toBe("so far $0.0084 est. · 1 not priced");
  });
  it("says est. when the charges priced so far are a local estimate, as a priced run does", () => {
    expect(cost({ ...unknown, basis: "estimate", so_far_usd: 0.0123, unpriced: 1 })).toBe("so far $0.0123 est. · 1 not priced");
  });
  it("a priced run shows its figure as before, and a null usd with neither field reads Unknown", () => {
    expect(cost({ ...unknown, usd: 0.5, basis: "estimate" })).toBe("$0.50 est.");
    expect(cost(unknown)).toBe("Unknown");
    expect(cost({ ...unknown, so_far_usd: 0.0123 } as Cost)).toBe("Unknown");
    expect(cost({ ...unknown, unpriced: 1 } as Cost)).toBe("Unknown");
  });
  it("the runs list says it too, not Unknown", async () => {
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { createElement } = await import("react");
    const { RunsList } = await import("../components/RunsList");
    const run = (unpriced as unknown as { body: Parameters<typeof RunsList>[0]["runs"] extends (infer R)[] | null ? R : never }).body;
    const html = renderToStaticMarkup(createElement(RunsList, { runs: [{ ...run, cost: { ...run.cost!, usd: null, so_far_usd: 0.0123, unpriced: 1 } }], agentName: () => "Meeting notes", onOpen: () => {} }));
    expect(html).toContain("so far $0.0123");
    expect(html).toContain("1 not priced");
    expect(html).not.toContain("Unknown");
  });
});

// Times read in the viewer's own zone: the browser's, never UTC. A run that started at 20:50:47Z reads 4:50 PM in
// Puerto Rico (UTC-4) and 5:50 AM the next day in Tokyo (UTC+9).
describe("when and clock, in the viewer's zone", () => {
  afterEach(() => { vi.unstubAllEnvs(); });
  const AT = "2026-11-04T20:50:47Z";
  it("reads a time in Puerto Rico's zone there", () => {
    vi.stubEnv("TZ", "America/Puerto_Rico");
    expect(when(AT)).toBe("Nov 4, 4:50 PM");
    expect(clock(AT)).toBe("04:50 PM");
  });
  it("reads the same instant in Tokyo's zone there, on the next day", () => {
    vi.stubEnv("TZ", "Asia/Tokyo");
    expect(when(AT)).toBe("Nov 5, 5:50 AM");
    expect(clock(AT)).toBe("05:50 AM");
  });
});

// One short label for a run everywhere: the id's random tail, so runs started in the same second differ.
describe("runLabel", () => {
  it("is the last 8 characters of the id, different for two UUIDv7s of the same millisecond", () => {
    expect(runLabel("01a1a869-ce4e-7cf5-abf8-c5407893934a")).toBe("7893934a");
    expect(runLabel("01a1a869-ce4e-7d11-9a02-3f6b0e21d7c5")).toBe("0e21d7c5");
  });
});

// Rendered Markdown (a run's answer, a note, a run file) comes from models and fetched pages: DOMPurify drops a link whose
// scheme runs script or carries a document (javascript:, data:, vbscript:, however it is spelled), and its text stays.
// http and https links stay links, opened in a new tab. Read from the DOM the HTML builds.
describe("markdown links", () => {
  const links = (text: string) => { const div = document.createElement("div"); div.innerHTML = markdown(text); return div; };
  it("keeps no link whose scheme runs script or carries a document, and keeps its text", () => {
    for (const href of ["javascript:alert(1)", "JaVaScRiPt:alert(1)", "java&#x09;script:alert(1)", "data:text/html,<script>alert(1)</script>", "vbscript:msgbox(1)"]) {
      for (const text of [`[click](${href})`, `<a href="${href}">click</a>`]) {
        const div = links(text);
        expect(div.textContent).toContain("click");
        expect([...div.querySelectorAll("[href]")].map((a) => a.getAttribute("href"))).toEqual([]);
      }
    }
  });
  it("keeps http and https links, opened in a new tab", () => {
    const div = links("[a](https://example.com/a) and <a href=\"http://example.com/b\">b</a>");
    expect([...div.querySelectorAll("a")].map((a) => [a.getAttribute("href"), a.getAttribute("target"), a.getAttribute("rel")])).toEqual([["https://example.com/a", "_blank", "noopener noreferrer"], ["http://example.com/b", "_blank", "noopener noreferrer"]]);
  });
  // Catches a remote image read as the run file its path shares: drawn from the run's file, or dropped as the main artifact.
  it("leaves a remote image as it is when a run file has the same path", () => {
    const files = { paths: ["images/chart.png"], url: (path: string) => `/runs/r/files/${path}`, shown: "images/chart.png" };
    for (const src of ["https://cdn.example/images/chart.png", "HTTP://cdn.example/images/chart.png"]) {
      const div = document.createElement("div");
      // The local embed is the main artifact (shown above the report) and is left out; the remote one stays.
      div.innerHTML = markdown(`![chart](${src}) and ![local](images/chart.png)`, files);
      expect([...div.querySelectorAll("img")].map((img) => [img.getAttribute("src"), img.hasAttribute("data-run-embed")])).toEqual([[src, false]]);
    }
  });
  it("keeps no image whose source runs script, beside one that loads", () => {
    const div = links("![ok](https://example.com/i.png) ![x](javascript:alert(1)) <img src=\"javascript:alert(1)\" alt=\"y\">");
    const srcs = [...div.querySelectorAll("img")].map((i) => i.getAttribute("src"));
    expect(srcs).toContain("https://example.com/i.png");
    expect(srcs.filter((s) => s !== null && /script/i.test(s))).toEqual([]);
  });
});

describe("workspace Markdown", () => {
  const files = { paths: ["change.patch", "chart.png"], url: (path: string) => `/files/${path}` };

  describe.each(["sandbox:/workspace/", "/workspace/"])("%s", (root) => {
    it("opens change.patch with the relative file button", () => {
      const answer = markdown(`[change.patch](${root}change.patch)`, files);
      expect(answer).toContain('<button type="button" title="Open change.patch" data-run-file="change.patch">change.patch</button>');
      expect(answer).toBe(markdown("[change.patch](change.patch)", files));
    });

    it("embeds chart.png from the run", () => {
      expect(markdown(`![chart](${root}chart.png)`, files)).toContain('<img src="/files/chart.png" alt="chart" data-run-embed="chart.png">');
    });

    it.each([
      ["missing file", { paths: ["workspace/change.patch", "workspace/chart.png"] }],
      ["absent files", undefined],
      ["empty list", { paths: [] }],
      ["shared run", { paths: [], images: false }],
    ] as const)("shows the label and alt text for %s", (_, available) => {
      expect(markdown(`[patch](${root}change.patch) ![chart](${root}chart.png)`, available).trim()).toBe("<p>patch chart</p>");
    });
  });

  it("keeps the width an answer gives a file's image", () => {
    expect(markdown('<img src="/workspace/chart.png" width="300" alt="chart">', files)).toContain('width="300"');
  });

  it("reads an HTML image or link of a workspace file as the Markdown ones", () => {
    const html = markdown(`<img src="sandbox:/workspace/chart.png" alt="chart"> <a href='sandbox:/workspace/change.patch'>patch</a>`, files);
    expect(html).toContain('<img src="/files/chart.png" alt="chart" data-run-embed="chart.png">');
    expect(html).toContain('data-run-file="change.patch">patch</button>');
    expect(markdown('<img src="sandbox:/workspace/none.png" alt="none"> <img src="sandbox:/other/chart.png" alt="other">', files)).not.toMatch(/src=|data-run-/);
  });

  it("distinguishes a relative workspace directory from the workspace root", () => {
    const div = document.createElement("div");
    div.innerHTML = markdown("[a](workspace/x) [b](/workspace/x) [c](sandbox:/workspace/workspace/x)", { paths: ["x", "workspace/x"] });
    expect([...div.querySelectorAll("button")].map(b => b.dataset.runFile)).toEqual(["workspace/x", "x", "workspace/x"]);
  });

  it("opens a file of the run's own folder in its agent's by its whole path, and no other run's", () => {
    const div = document.createElement("div");
    div.innerHTML = markdown("[a](/workspace/runs/r1/work/x) [b](/workspace/agents/a/runs/r1/work/x) [c](runs/r1/work/x) [d](/workspace/runs/r2/work/x) [e](/workspace/runs/r1/work/y)", { paths: ["x"], run: "r1" });
    expect([...div.querySelectorAll("button")].map(b => [b.textContent, b.dataset.runFile])).toEqual([["a", "x"], ["b", "x"], ["c", "x"]]);
  });

  it("resolves only relative links from the document folder", () => {
    const div = document.createElement("div");
    div.innerHTML = markdown("[a](x) [b](sandbox:/workspace/x)", { paths: ["x", "notes/x"], from: "notes" });
    expect([...div.querySelectorAll("button")].map(b => b.dataset.runFile)).toEqual(["notes/x", "x"]);
  });

  it.each([
    "other:/workspace/x", "sandbox://host/workspace/x", "sandbox:/other/x", "/other/x",
    "/workspace/../x", "sandbox:/workspace/%2e%2e/x", "/workspace/x?q=y", "sandbox:/workspace/x#section",
  ])("rejects %s", (href) => {
    const div = document.createElement("div");
    div.innerHTML = markdown(`[label](${href})`, { paths: ["x", "workspace/x", "other/x"] });
    expect(div.textContent?.trim()).toBe("label");
    expect(div.querySelector("[href], [data-run-file]")).toBeNull();
  });

  it("keeps mailto and report citations beside a file", () => {
    const html = markdown("[mail](mailto:a@example.com) [S1] [patch](sandbox:/workspace/change.patch)", files, new Set(["S1"]));
    expect(html).toContain('href="mailto:a@example.com"');
    expect(html).toContain('data-cites="S1"');
    expect(html).toContain('data-run-file="change.patch"');
  });

  it("drops forged file attributes and unsafe addresses", () => {
    const html = markdown('<span data-run-file="missing" data-run-embed="missing">text</span> [x](javascript:alert(1)) [y](unknown:link)', files);
    expect(html).not.toMatch(/data-run-|href=/);
  });
});
