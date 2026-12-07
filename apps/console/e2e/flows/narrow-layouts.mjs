// The console's layout where the window is short or half a page, measured in a real browser (jsdom has no media queries):
//  - a phone on its side (844x390, 932x430) with a run waiting on a question: the page has no desktop sidebar (the top bar and
//    its menu, as in portrait), and the page scrolls as a whole, so the question and the Report and Timeline bodies can be
//    read in full, not clipped to the nothing the window leaves under the tabs.
//  - the Playground at 1500 px with a run working: the Response panel's four actions (Raise the cap, Stop, Cancel run, Archive)
//    show and the run's title keeps a width a person can read; the actions wrap onto their own row instead of squeezing it.
//  - an agent's page side by side (1280 px wide, 720 and 420 high) whose description runs to pages: the name and the id stay
//    in view, the description scrolls in a box of its own, and the details under them keep a share of the column and can
//    be scrolled to their end; scrolling them does not move the name.
//  - an agent's Run box at desktop widths where the workspace beside the details is narrow (1024 to 1280 px) and in one
//    column (900 px): the Attach files drop zone keeps a width its words can be read in, never a thin column with a word
//    a line beside "Run with your coding agent"; where the row has no room for both, they stack.
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "../harness.mjs";

const BROWSER = { BROWSERBASE_API_KEY: "not-a-secret", BROWSERBASE_PROJECT_ID: "e2e-project" };

/** Is `el` in view in full: inside the window and inside every ancestor that clips it? (A zero-height scroller clips all.) */
const inView = (el) => {
  const r = el.getBoundingClientRect();
  if (r.width === 0 || r.height === 0) return false;
  if (r.top < 0 || r.left < 0 || r.bottom > innerHeight + 0.5 || r.right > innerWidth + 0.5) return false;
  for (let p = el.parentElement; p; p = p.parentElement) {
    const o = getComputedStyle(p);
    if (o.overflowX === "visible" && o.overflowY === "visible") continue;
    const b = p.getBoundingClientRect();
    if (r.top < b.top - 0.5 || r.bottom > b.bottom + 0.5 || r.left < b.left - 0.5 || r.right > b.right + 0.5) return false;
  }
  return true;
};

export const phoneLandscape = {
  name: "phone-landscape",
  signedIn: true,
  server: { faux: "faux-browse-ask.mjs", fauxBrowser: "faux-browser.mjs", env: BROWSER },
  async run({ page, base, api }) {
    const made = await api("POST", "/agents", { definition: { id: "asker", name: "Asker", instructions: "Browse, then ask.", tools: ["browser", "ask_person"] } });
    check(made.status === 201, `creating the agent answered ${made.status}`);
    const started = await api("POST", "/agents/asker/runs", { input: { content: "Browse the example page." } });
    check(started.status === 202, `starting the run answered ${started.status}`);
    const runId = started.body.run_id;
    for (const [width, height] of [[844, 390], [932, 430]]) {
      const at = `${width}x${height}`;
      await page.setViewportSize({ width, height });
      await page.goto(`${base}/#/runs/${encodeURIComponent(runId)}`);
      await page.reload();
      const question = page.getByText("Shall I go on?").first();
      await question.waitFor({ timeout: 45_000 });
      check(!(await page.locator("aside").isVisible()), `${at}: the desktop sidebar shows`);
      check(await page.getByRole("button", { name: "Navigation" }).isVisible(), `${at}: the phone's menu button is missing`);
      // The page scrolls as a whole: its one scroller (main) holds more than it shows, and every tab's body can be brought into full view.
      const scrolls = await page.locator("main").evaluate((m) => m.scrollHeight > m.clientHeight);
      check(scrolls, `${at}: the page does not scroll`);
      for (const tab of ["Report", "Timeline"]) {
        await page.getByRole("tab", { name: tab }).click();
        await question.waitFor();
        await question.scrollIntoViewIfNeeded();
        check(await question.evaluate(inView), `${at}: the question is not readable on the ${tab} tab`);
      }
    }
  },
};

export const playgroundHalfPage = {
  name: "playground-1500",
  signedIn: true,
  server: () => ({ faux: "faux-browse-hold.mjs", fauxBrowser: "faux-browser.mjs", env: { ...BROWSER, FAUX_HOLD_DIR: mkdtempSync(join(tmpdir(), "layout-hold-")) } }),
  async run({ page, base, api }) {
    const made = await api("POST", "/agents", { definition: { id: "worker", name: "Worker", instructions: "Browse, then hold.", tools: ["browser", "ask_person"] } });
    check(made.status === 201, `creating the agent answered ${made.status}`);
    await page.setViewportSize({ width: 1500, height: 900 });
    await page.goto(`${base}/#/playground`);
    const picker = page.locator("#playground-agent");
    await picker.waitFor();
    if (!/Worker/.test(await picker.innerText())) {
      await picker.click();
      await page.getByRole("option", { name: "Worker" }).click();
    }
    await page.locator('section[aria-label="Request"] textarea').first().fill("Summarise the example page and name the three figures it lists, with their units.");
    await page.getByPlaceholder("e.g. 0.50").fill("5");
    await page.getByRole("button", { name: "Send request" }).click();
    const panel = page.locator('section[aria-label="Code and response"]');
    const actions = ["Raise the cap", "Stop", "Cancel run", "Archive"];
    for (const name of actions) await panel.getByRole("button", { name, exact: true }).waitFor({ timeout: 45_000 });
    const title = panel.getByRole("heading", { level: 1 });
    await title.waitFor();
    const width = await title.evaluate((h) => h.getBoundingClientRect().width);
    check(width >= 120, `the run's title is ${Math.round(width)} px wide beside its actions`);
    for (const name of actions) check(await panel.getByRole("button", { name, exact: true }).isVisible(), `${name} is not visible`);
    check(!!(await title.getAttribute("title")), "the title does not carry its full text for hover");
  },
};

export const agentLongDescription = {
  name: "agent-long-description",
  signedIn: true,
  async run({ page, base, api }) {
    const description = `${"Reads each invoice against its purchase order and says where they differ. ".repeat(120)}https://example.test/${"segment".repeat(20)}`;
    const short = await api("POST", "/agents", { definition: { id: "terse", name: "Terse", description: "Reads invoices.", instructions: "Answer in one line.", tools: [] } });
    check(short.status === 201, `creating the second agent answered ${short.status}`);
    const made = await api("POST", "/agents", { definition: { id: "wordy", name: "Wordy", description, instructions: "Answer in one line.", tools: [] } });
    check(made.status === 201, `creating the agent answered ${made.status}`);
    for (const [width, height] of [[1280, 720], [1280, 420]]) {
      const at = `${width}x${height}`;
      await page.setViewportSize({ width, height });
      await page.goto(`${base}/#/agents/wordy`);
      await page.reload();
      const overview = page.locator('aside[aria-label="Agent overview"]');
      const name = overview.getByRole("heading", { level: 1 });
      await name.waitFor({ timeout: 45_000 });
      const details = overview.locator("[data-agent-details]");
      await details.locator('[aria-label="Live jobs"]').waitFor();
      check(await name.evaluate(inView), `${at}: the agent's name is not in view`);
      check(await overview.getByText("wordy", { exact: true }).evaluate(inView), `${at}: the agent's id is not in view`);
      const text = overview.locator("[data-agent-description]");
      check(await text.evaluate((box) => box.clientHeight >= 20 && box.scrollHeight > box.clientHeight), `${at}: the description does not scroll in a box of its own`);
      const sizes = await details.evaluate((box) => ({ box: box.getBoundingClientRect().height, column: box.parentElement.getBoundingClientRect().height }));
      // A word wider than the column wraps, and the box that scrolls can be reached and named without a pointer.
      check(await text.evaluate((box) => box.scrollWidth <= box.clientWidth), `${at}: a long word in the description runs past the box`);
      check(await text.evaluate((box) => box.tabIndex === 0 && box.getAttribute("aria-label") === "Agent description"), `${at}: the scrolling description cannot take the keyboard's focus`);
      check(sizes.box >= sizes.column * 0.3, `${at}: the details have ${Math.round(sizes.box)} px of a ${Math.round(sizes.column)} px column`);
      const before = await name.evaluate((h) => h.getBoundingClientRect().top);
      const reached = await details.evaluate((box) => {
        box.scrollTop = box.scrollHeight;
        const last = box.querySelector('[aria-label="Live jobs"]').getBoundingClientRect();
        const frame = box.getBoundingClientRect();
        return { scrolled: box.scrollTop, ends: last.bottom <= frame.bottom + 0.5 && last.bottom > frame.top, inWindow: frame.bottom <= innerHeight + 0.5 };
      });
      check(reached.scrolled > 0, `${at}: the details do not scroll`);
      check(reached.ends && reached.inWindow, `${at}: the last of the details cannot be brought into view`);
      check(await name.evaluate((h) => h.getBoundingClientRect().top) === before, `${at}: scrolling the details moved the agent's name`);
    }
    // A name long enough to fill its half scrolls the block, which then is a named stop for the keyboard; the description keeps a line.
    const long = await api("POST", "/agents", { definition: { id: "titled", name: "A name that goes on and on ".repeat(12).trim(), description: "Reads invoices.", instructions: "Answer in one line.", tools: [] } });
    check(long.status === 201, `creating the third agent answered ${long.status}`);
    await page.goto(`${base}/#/agents/titled`);
    await page.reload();
    await page.locator("[data-agent-details] [aria-label='Live jobs']").waitFor({ timeout: 45_000 });
    const block = page.locator("[data-agent-heading]");
    check(await block.evaluate((box) => box.scrollHeight > box.clientHeight && box.tabIndex === 0 && box.getAttribute("aria-label") === "Agent name and description"), "a name block that scrolls cannot take the keyboard's focus");
    check(await page.locator("[data-agent-description]").evaluate((box) => box.clientHeight >= 28), "the description under a long name keeps no line");
    check(await page.locator("[data-agent-details]").evaluate((box) => box.clientHeight >= 60), "the details under a long name keep no room");
    // A description that fits is no stop for the keyboard.
    await page.goto(`${base}/#/agents/terse`);
    await page.reload();
    await page.getByRole("heading", { level: 1, name: "Terse" }).waitFor({ timeout: 45_000 });
    check(await page.locator("[data-agent-description]").evaluate((box) => !box.hasAttribute("tabindex") && !box.hasAttribute("role")), "a description that fits takes the keyboard's focus");
    check(await page.locator("[data-agent-heading]").evaluate((box) => !box.hasAttribute("tabindex") && !box.hasAttribute("role")), "a name block that fits takes the keyboard's focus");
  },
};

export const agentRunBoxNarrow = {
  name: "agent-run-box-narrow",
  signedIn: true,
  async run({ page, base, api }) {
    const made = await api("POST", "/agents", { definition: { id: "filer", name: "Filer", description: "Reads the files it is given.", instructions: "Answer in one line.", tools: [] } });
    check(made.status === 201, `creating the agent answered ${made.status}`);
    for (const width of [1024, 1100, 1180, 1280, 900]) {
      const at = `${width}x800`;
      await page.setViewportSize({ width, height: 800 });
      await page.goto(`${base}/#/agents/filer`);
      await page.reload();
      const zone = page.locator('[data-run-here] [aria-label="Files for the run"]');
      await zone.waitFor({ timeout: 45_000 });
      const words = zone.getByText(/or drop them here/);
      const sized = await words.evaluate((el) => {
        const line = parseFloat(getComputedStyle(el).lineHeight) || 20;
        const zone = el.closest('[aria-label="Files for the run"]').getBoundingClientRect();
        return { zone: zone.width, lines: Math.round(el.getBoundingClientRect().height / line) };
      });
      check(sized.zone >= 300, `${at}: the drop zone is ${Math.round(sized.zone)} px wide`);
      check(sized.lines <= 3, `${at}: the drop zone's words run to ${sized.lines} lines`);
    }

    const run = page.getByRole("region", { name: "Start a run" });
    const files = run.getByRole("group", { name: "Files for the run" });
    const handoff = run.getByRole("group", { name: "Run with your coding agent options" });
    await page.setViewportSize({ width: 639, height: 800 });
    check(await files.isVisible(), "639 px: files are hidden");
    check(!(await handoff.isVisible()), "639 px: the coding-agent handoff is visible on mobile");
    await page.setViewportSize({ width: 640, height: 800 });
    check(await handoff.isVisible(), "640 px: the coding-agent handoff is hidden");
    await page.setViewportSize({ width: 1600, height: 800 });
    const fileBox = await files.boundingBox();
    const handoffBox = await handoff.boundingBox();
    const beside = fileBox && handoffBox && handoffBox.x >= fileBox.x + fileBox.width - 1
      && handoffBox.y < fileBox.y + fileBox.height && handoffBox.y + handoffBox.height > fileBox.y;
    check(beside, "1600 px: the coding-agent handoff is not beside the files");

    await page.setViewportSize({ width: 1600, height: 300 });
    await handoff.getByRole("button", { name: "Run with your coding agent", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Run with your coding agent" });
    const draft = dialog.getByRole("textbox", { name: "Prompt to copy" });
    await draft.fill("");
    await page.keyboard.press("Tab");
    check(await dialog.evaluate((el) => el.contains(document.activeElement)), "Tab left the empty draft dialog");
    await draft.fill("Review this report.");
    await draft.evaluate((el) => { el.style.height = "720px"; });
    const copy = dialog.getByRole("button", { name: "Copy prompt" });
    await copy.scrollIntoViewIfNeeded();
    check(await copy.evaluate(inView), "the copy button cannot scroll into view in a 300 px window");
  },
};

export const triggerHeaderNarrow = {
  name: "trigger-header-narrow",
  signedIn: true,
  // A webhook trigger's secret is sealed: a seal key made for this run alone, never printed.
  server: () => ({ env: { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") } }),
  async run({ page, base, api }) {
    const agent = await api("POST", "/agents", { definition: { id: "router", name: "Router", instructions: "Say hello.", tools: [] } });
    check(agent.status === 201, `creating the agent answered ${agent.status}`);
    const made = await api("POST", "/triggers", { name: "stream-ring", source: { kind: "webhook", signature: "stream" }, target: { kind: "start_run", agent_id: "router", input: { content: "A note." }, max_cost_usd: 0.5 } });
    check(made.status === 201, `making the trigger answered ${made.status}: ${JSON.stringify(made.body)}`);
    const id = made.body.id;
    // With the sidebar beside a pane (800, 1024) and on a phone (390): the name and its one line keep a width a person reads
    // them in, the actions wrap under them where the row has no room for both, and nothing scrolls sideways.
    for (const width of [800, 1024, 1440, 390]) {
      const at = `${width}x900`;
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${base}/#/triggers/${encodeURIComponent(id)}`);
      await page.reload();
      // Attached, not visible: a name squeezed to no width is what this measures.
      const title = page.locator("main h1", { hasText: "stream-ring" });
      await title.waitFor({ state: "attached", timeout: 45_000 });
      await page.getByRole("button", { name: "Set secret" }).waitFor({ timeout: 45_000 });
      for (const open of [false, true]) {
        const state = `${at}${open ? ", Set secret open" : ""}`;
        if (open) await page.getByRole("button", { name: "Set secret" }).click();
        const sized = await title.evaluate((h) => {
          const line = h.nextElementSibling;
          const column = h.closest("main").getBoundingClientRect().width;
          const lh = parseFloat(getComputedStyle(line).lineHeight) || 20;
          return { title: h.getBoundingClientRect().width, column, lines: Math.round(line.getBoundingClientRect().height / lh) };
        });
        check(sized.title >= Math.min(256, sized.column - 48), `${state}: the trigger's name is ${Math.round(sized.title)} px wide in a ${Math.round(sized.column)} px column`);
        check(sized.lines <= 2, `${state}: the line under the name runs to ${sized.lines} lines`);
        const action = open ? page.getByRole("textbox", { name: "Stream's signing secret" }) : page.getByRole("button", { name: "Set secret" });
        check(await action.evaluate(inView), `${state}: ${open ? "the secret's field" : "Set secret"} is not in view`);
        check(await page.locator("main").evaluate((m) => m.scrollWidth <= m.clientWidth + 0.5), `${state}: the page scrolls sideways`);
      }
    }
  },
};

export default [phoneLandscape, playgroundHalfPage, agentLongDescription, agentRunBoxNarrow, triggerHeaderNarrow];
