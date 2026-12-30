// The agent's ask, answered from the run page with Done: the run's model asks for the person in its browser
// (faux-browse-handoff: a snapshot, then browser_request_handoff, then a question naming the hand-off's result), so the
// run reads input_required with the ask as pending (kind "browser"). The page moves to the Screen tab, and the card above
// it says what to do and how it will know; Done posts the one hand-back (POST …/computer/hand-back, every kind's) once,
// and the run goes on to its question with the hand-off's result "done". Words begun before it are held once, then answer it.
import { check, stood } from "../harness.mjs";

const AGENT = "asker";

export default {
  name: "ask-done",
  signedIn: true,
  server: {
    faux: "faux-browse-handoff.mjs",
    fauxBrowser: "faux-browser.mjs",
    // The browser tool is offered with a vendor's variables set; the fake backend never reads their values.
    env: { BROWSERBASE_API_KEY: "not-a-secret", BROWSERBASE_PROJECT_ID: "e2e-project" },
  },
  async run({ page, base, api }) {
    const made = await api("POST", "/agents", { definition: { id: AGENT, name: "Ask", instructions: "Browse.", tools: ["browser", "ask_person"] } });
    check(made.status === 201, `creating the agent answered ${made.status}`);
    const started = await api("POST", `/agents/${AGENT}/runs`, { input: { content: "Browse the example page." } });
    check(started.status === 202, `starting the run answered ${started.status}`);
    const runId = started.body.run_id;
    const runPath = `/v2/runs/${encodeURIComponent(runId)}`;
    const readAs = (is) => page.waitForResponse(async (r) => {
      if (r.request().method() !== "GET" || new URL(r.url()).pathname !== runPath || !r.ok()) return false;
      return is(await r.json().catch(() => null));
    });
    const runRead = (kind) => readAs((run) => run?.pending?.kind === kind);

    const asked = runRead("browser");
    await page.goto(`${base}/#/runs/${encodeURIComponent(runId)}`);
    const pending = (await (await asked).json()).pending;
    const card = page.getByRole("region", { name: "Waiting for you at the computer" });
    await card.getByText("Waiting for you · browser").waitFor();
    await card.getByText(`The agent asks you to: ${pending.instruction}`).waitFor();
    await card.getByText(`Done when: ${pending.completion_condition}`).waitFor();
    await page.getByRole("tab", { name: "Screen", selected: true }).waitFor();

    // Done answers it, once, at the one hand-back: the run goes on to its question with the hand-off's result.
    let posts = 0;
    const route = `${runPath}/computer/hand-back`;
    page.on("request", (r) => { if (r.method() === "POST" && new URL(r.url()).pathname === route) posts += 1; });
    const moved = runRead("question");
    // Words begun while the run waited at its browser are not the answer to the question that comes next.
    const box = page.locator("#composer");
    await box.fill("Sign in with the second account");
    await stood(card);
    await card.getByRole("button", { name: "Done" }).click();
    const next = (await (await moved).json()).pending, question = next.question ?? "";
    const result = JSON.parse(question.replace(/^Hand-off: /, ""));
    check(result.ok === true && result.outcome === "done", `the hand-off's result: ${question}`);
    check(posts === 1, `Done posted ${posts} times to the hand-back`);
    await card.waitFor({ state: "detached" });

    // The page shows the run at work between the two: a press then would be held once more when the question comes.
    await page.locator('label[for="composer"]', { hasText: "Answer the question" }).waitFor();

    // The first Enter sends nothing and says so; the second sends them, as the answer to the question now asked.
    const messages = [];
    page.on("request", (r) => { if (r.method() === "POST" && new URL(r.url()).pathname === `${runPath}/messages`) messages.push(r.postDataJSON()); });
    await box.press("Enter");
    await page.getByRole("alert").getByText("Not sent: what the run waits on changed while you wrote.").waitFor();
    check(messages.length === 0 && await box.inputValue() === "Sign in with the second account", `the first Enter must send nothing and keep the words: ${JSON.stringify(messages)}`);
    // The run's end closes its browser: the Screen tab's live view is up by then, or its socket would find the browser gone.
    await page.frameLocator('iframe[title="The run\'s screen"]').locator("#hands:not([hidden]), #watching:not([hidden])").first().waitFor();
    const ended = readAs((run) => run?.status === "completed");
    await box.press("Enter");
    await ended;
    check(messages.length === 1 && messages[0].content === "Sign in with the second account" && messages[0].question_asked_at === next.asked_at, `the second Enter must answer the question asked at ${next.asked_at}, once: ${JSON.stringify(messages)}`);
  },
};
