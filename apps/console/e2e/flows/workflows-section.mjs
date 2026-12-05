// The Workflows section in a real browser, on the faux model (packages/serve/test/fixtures/faux-model.mjs):
//  - workflows-section: from the navigation, a workflow made from Blank. A move away while its name is typed asks first, and
//    Stay keeps the form; Create makes the agent and opens its editor at #/workflows/{id}/edit. An edit to the agent
//    step's instructions turns Save on, and Save makes revision 2. Run starts that revision with the workflow's example
//    input, and the run's page follows it to its end. The list then shows the workflow at its revision.
//  - workflows-editor-layout: at 1280x900 the editor's JSON and its graph are both in view, side by side, with nothing to
//    scroll sideways.
import { check } from "../harness.mjs";

const NAME = "Invoice check";
const INSTRUCTIONS = "Check the invoice's total against its lines, and put what you found in `answer`.";
/** The run states a run ends in, as the run page labels them (lib/runState.ts). */
const ENDED = /^(Completed|Failed|Cancelled|Escalated|Needs review)$/;

const workflowsSection = {
  name: "workflows-section",
  signedIn: true,
  async run({ page, base, api }) {
    await page.goto(`${base}/#/runs`);
    const nav = page.getByRole("navigation", { name: "Navigation", exact: true });
    await nav.getByRole("button", { name: "Workflows", exact: true }).click();
    await page.waitForURL((url) => url.hash === "#/workflows");
    // A fresh server has none: the line, and New workflow under it.
    await page.getByText("No workflows yet.", { exact: true }).waitFor();
    await page.getByRole("button", { name: "New workflow", exact: true }).click();
    await page.waitForURL((url) => url.hash === "#/workflows/new");

    // Blank is where a new workflow starts.
    const name = page.locator("#workflow-name");
    await name.fill(NAME);
    check(await page.getByRole("radio", { name: "Blank", exact: true }).isChecked(), "a new workflow does not start from Blank");

    // A move away with the name typed asks first; Stay keeps the page and what was typed.
    await nav.getByRole("button", { name: "Runs", exact: true }).click();
    // Headless UI's dialog root has no box of its own: what shows is its panel, so the wait is on the panel's button.
    const leave = page.getByRole("dialog", { name: "Leave without saving?" });
    const stay = leave.getByRole("button", { name: "Stay", exact: true });
    const asked = await Promise.race([
      stay.waitFor().then(() => true, () => false),
      page.waitForURL((url) => url.hash !== "#/workflows/new").then(() => false, () => false),
    ]);
    check(asked, `the move away did not ask first: the page went to ${new URL(page.url()).hash} and the typed name was dropped`);
    check(new URL(page.url()).hash === "#/workflows/new", `the move away was not held: the page is at ${new URL(page.url()).hash}`);
    await stay.click();
    await leave.waitFor({ state: "detached" });
    check(new URL(page.url()).hash === "#/workflows/new", `Stay left the form: the page is at ${new URL(page.url()).hash}`);
    check((await name.inputValue()) === NAME, `Stay did not keep the name: it reads ${JSON.stringify(await name.inputValue())}`);

    // Create: the agent is made from the blank workflow, named as typed, and its editor opens.
    const creating = page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/v2/agents");
    await page.getByRole("button", { name: "Create workflow", exact: true }).click();
    const created = await creating;
    check(created.status() === 201, `creating the workflow answered ${created.status()}: ${await created.text()}`);
    const sent = JSON.parse(created.request().postData() ?? "{}").definition;
    check(sent?.name === NAME && sent?.workflow?.name === NAME && sent?.workflow?.root?.steps?.length === 1, `the create sent ${JSON.stringify(sent)}`);
    const id = (await created.json()).agent_id;
    await page.waitForURL((url) => url.hash === `#/workflows/${encodeURIComponent(id)}/edit`);

    // The editor: the graph first at this width, the saved workflow's JSON one click away, Save off until it changes.
    await page.getByRole("img", { name: "The workflow's graph" }).waitFor();
    await page.getByRole("button", { name: /^JSON/ }).click();
    const json = page.getByRole("textbox", { name: "Workflow JSON", exact: true });
    await json.waitFor();
    const save = page.getByRole("button", { name: "Save revision", exact: true });
    const run = page.getByRole("button", { name: "Run", exact: true });
    const bar = page.locator("main header").first();
    await bar.getByText("revision 1", { exact: true }).waitFor();
    check(await save.isDisabled(), "Save is on before anything changed");
    check(await run.isEnabled(), "Run is off on the saved workflow");

    // An edit to the agent step's instructions: Save turns on, and Run waits for it.
    const doc = JSON.parse(await json.inputValue());
    check(doc.root.steps[0].node === "agent", `the blank workflow's step is ${doc.root.steps[0].node}, not an agent step`);
    doc.root.steps[0].instructions = INSTRUCTIONS;
    await json.fill(JSON.stringify(doc, null, 2));
    await bar.getByText("revision 1 · unsaved changes", { exact: true }).waitFor();
    check(await save.isEnabled(), "Save is off after the instructions changed");
    check(await run.isDisabled(), "Run is on with unsaved changes");

    // Save: revision 2, on the server too.
    const saving = page.waitForResponse((r) => r.request().method() === "PUT" && new URL(r.url()).pathname === `/v2/agents/${encodeURIComponent(id)}/definition`);
    await save.click();
    const saved = await saving;
    check(saved.ok(), `the save answered ${saved.status()}: ${await saved.text()}`);
    await page.getByRole("status").filter({ hasText: "Saved revision 2." }).waitFor();
    await bar.getByText("revision 2", { exact: true }).waitFor();
    const agent = await api("GET", `/agents/${encodeURIComponent(id)}`);
    check(agent.body.revisions === 2, `the agent has ${agent.body.revisions} revisions, not 2`);
    check(agent.body.definition.workflow.root.steps[0].instructions === INSTRUCTIONS, "the saved revision does not hold the new instructions");
    check(await save.isDisabled() && await run.isEnabled(), "after the save, Save is still on or Run still off");

    // Run: the dialog starts from the workflow's example input, and starts revision 2.
    await run.click();
    const dialog = page.getByRole("dialog", { name: `Run ${NAME}` });
    const box = dialog.getByRole("textbox", { name: "The workflow's input, as JSON", exact: true });
    await box.waitFor();
    const input = JSON.parse(await box.inputValue());
    const example = doc.schemas.Input.examples[0];
    check(JSON.stringify(input) === JSON.stringify(example), `the run's input starts as ${JSON.stringify(input)}, not the example ${JSON.stringify(example)}`);
    const starting = page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === `/v2/agents/${encodeURIComponent(id)}/runs`);
    await dialog.getByRole("button", { name: "Start run", exact: true }).click();
    const started = await starting;
    check(started.status() === 202, `the start answered ${started.status()}: ${await started.text()}`);
    const body = JSON.parse(started.request().postData() ?? "{}");
    // What the start sends, not just what the dialog shows: the faux model answers any input the same way, so a run
    // started on another input would end as this one does.
    check(JSON.stringify(body.input) === JSON.stringify(example), `the run sent input ${JSON.stringify(body.input)}, not the example ${JSON.stringify(example)}`);
    check(body.revision != null && body.revision === agent.body.revision, `the run started revision ${body.revision}, not the page's ${agent.body.revision}`);
    const runId = (await started.json()).run_id;
    await page.waitForURL((url) => url.hash === `#/runs/${encodeURIComponent(runId)}`);

    // The run's page follows it to its end. The faux model answers a workflow's agent step by submitting
    // { answer: 42 } (its default for a node with a submit tool, whatever the instructions say), and the blank workflow's
    // Answer schema takes a string: each delivery is refused, and once its attempts are spent the run ends Failed. No rule
    // of the faux model submits a string answer, so the blank workflow cannot complete on it. What the page shows is the
    // run's own end.
    const label = page.getByRole("heading", { level: 1 }).locator("xpath=..").getByText(ENDED);
    await label.waitFor({ timeout: 45_000 });
    const ended = await api("GET", `/runs/${encodeURIComponent(runId)}`);
    const shown = (await label.textContent())?.trim();
    check(shown === "Failed" && ended.body.status === "failed", `the run's page reads ${shown} and the run is ${ended.body.status}: the faux model's run of the blank workflow ends failed`);
    // Failed for that reason, and no other (an input refused, a workflow that did not load, a server error). The input and
    // the revision the run started on are checked above, in the start's own body.
    const why = ended.body.error;
    check(why?.details?.reason === "workflow_failed" && /submission does not satisfy the schema: \/answer: must be string/.test(why.message ?? ""), `the run failed for another reason: ${JSON.stringify(why)}`);
    check(ended.body.agent_version === 2, `the run ran version ${ended.body.agent_version} of the workflow, not 2`);

    // Back on Workflows: the workflow, at its revision.
    await nav.getByRole("button", { name: "Workflows", exact: true }).click();
    await page.waitForURL((url) => url.hash === "#/workflows");
    const row = page.getByRole("list", { name: "Workflows", exact: true }).getByRole("listitem").filter({ hasText: NAME });
    await row.waitFor();
    await row.getByText("2 revisions", { exact: true }).waitFor();
    await row.getByText("1 run", { exact: true }).waitFor();
  },
};

const workflowsEditorLayout = {
  name: "workflows-editor-layout",
  signedIn: true,
  async run({ page, base }) {
    await page.setViewportSize({ width: 1280, height: 900 });
    // The blank workflow the section makes, by its own create: the editor opens on it.
    await page.goto(`${base}/#/workflows/new`);
    await page.locator("#workflow-name").fill(NAME);
    const creating = page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/v2/agents");
    await page.getByRole("button", { name: "Create workflow", exact: true }).click();
    const id = (await (await creating).json()).agent_id;
    await page.waitForURL((url) => url.hash === `#/workflows/${encodeURIComponent(id)}/edit`);
    const graph = page.getByRole("img", { name: "The workflow's graph" });
    await graph.waitFor();
    await page.evaluate(() => document.fonts.ready);
    const measure = () => page.evaluate(() => {
      const box = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
      const main = document.querySelector("main");
      const body = main.querySelector("[data-page-body]");
      const sideways = (el) => el.scrollWidth - el.clientWidth;
      return {
        json: box(document.querySelector('textarea[aria-label="Workflow JSON"]')),
        graph: box(document.querySelector('[aria-label="The workflow\'s graph"]')),
        properties: box(document.querySelector('[aria-label="Node properties"]')),
        window: { width: innerWidth, height: innerHeight },
        sideways: { page: document.documentElement.scrollWidth - innerWidth, main: sideways(main), body: sideways(body) },
      };
    });
    const inView = (b, m) => !!b && b.width > 0 && b.height > 0 && b.left >= 0 && b.right <= m.window.width + 0.5 && b.top >= 0 && b.top < m.window.height;
    // At 1280x900: the graph, and the node's properties beside it, both in view; the JSON one click away.
    let m = await measure();
    check(inView(m.graph, m), `the graph is not in view at 1280x900: ${JSON.stringify(m.graph)}`);
    check(inView(m.properties, m), `Node properties are not in view at 1280x900: ${JSON.stringify(m.properties)}`);
    check(m.properties.left >= m.graph.right, `Node properties are not beside the graph: graph ${JSON.stringify(m.graph)}, properties ${JSON.stringify(m.properties)}`);
    check(!m.json || m.json.width === 0, `the JSON shows beside the graph at 1280x900: ${JSON.stringify(m.json)}`);
    check(Object.values(m.sideways).every((px) => px <= 0), `something scrolls sideways at 1280x900: ${JSON.stringify(m.sideways)}`);
    await page.getByRole("button", { name: /^JSON/ }).click();
    await page.getByRole("textbox", { name: "Workflow JSON", exact: true }).waitFor();
    m = await measure();
    check(inView(m.json, m), `the JSON is not in view at 1280x900 once picked: ${JSON.stringify(m.json)}`);
    // At 2xl (1536): the JSON, the graph and the properties side by side, and no switch.
    await page.setViewportSize({ width: 1536, height: 900 });
    m = await measure();
    check(inView(m.json, m) && inView(m.graph, m) && inView(m.properties, m), `not all three in view at 1536x900: ${JSON.stringify(m)}`);
    check(m.graph.left >= m.json.right && m.properties.left >= m.graph.right, `the three are not side by side at 1536x900: ${JSON.stringify(m)}`);
    check(!(await page.getByRole("button", { name: /^JSON/ }).isVisible()), "the JSON and graph switch shows at 2xl");
    check(Object.values(m.sideways).every((px) => px <= 0), `something scrolls sideways at 1536x900: ${JSON.stringify(m.sideways)}`);
  },
};

export default [workflowsSection, workflowsEditorLayout];
