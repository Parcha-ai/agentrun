import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClientError } from "@/lib/client";
import { CAPS, madeClient, madeRow, madeStart, madeTeam, QUESTION } from "@/lib/team.fixture";
import type { Run } from "@/lib/v2";
import { LiveRun } from "./LiveRun";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
// The worker that was open is kept in the history's entry, and the next test's page would open on it.
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; document.body.replaceChildren(); history.replaceState(null, ""); });

const t = madeTeam(Date.now());
async function page(lead: Run, workers: Run[], over: Parameters<typeof madeClient>[3] = {}, runId = lead.run_id, rows?: Parameters<typeof madeClient>[2]) {
  const box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
  await act(async () => root!.render(<LiveRun v2={madeClient(lead, workers, rows, over)} runId={runId} caps={CAPS} agentName={(id) => id} />));
}
/** Waits until `read` holds, with the page's own reads let through. */
const until = async <T,>(read: () => T | null | undefined | false): Promise<T> => {
  for (let i = 0; i < 100; i++) {
    const got = read();
    if (got) return got;
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  }
  throw new Error(`Never came. The page: ${document.body.textContent?.slice(0, 600)}`);
};
const button = (words: string, within: ParentNode = document) => [...within.querySelectorAll("button")].find((b) => b.textContent?.trim() === words);
const tab = (words: string) => [...document.querySelectorAll('[role="tab"]')].find((b) => b.textContent?.trim() === words);
const press = (el: Element) => act(async () => (el as HTMLElement).click());
const tile = (name: string) => until(() => document.querySelector(`[data-worker="run-${name}"]`));
const says = async (name: string, words: string) => { const at = await tile(name); await until(() => at.textContent?.includes(words)); };

/** Closing a worker takes a step back that lands later: waited for, or it lands in the next test. */
const wentBack = () => until(() => !(history.state as { worker?: unknown } | null)?.worker);

describe("the page of a run that leads a team", () => {
  it("opens on the team, with a tile for each worker and what the team cost", async () => {
    await page(t.lead, [t.working, t.asleep, t.done]);
    expect((await until(() => tab("Team 3"))).getAttribute("aria-selected")).toBe("true");
    await says("cart-totals", "Running the cart tests");
    await says("currency-switch", "waiting for review");
    await says("address-form", "out/change.patch");
    expect(document.body.textContent).toContain("$6.25 for the team");
  });
  it("leaves the page of a run that leads nobody as it is, and reads no team", async () => {
    const listRuns = vi.fn();
    await page(t.lead, [], { listRuns }, "lead", { lead: [madeRow("final_answer", "Done", { text: "Done" })] });
    await until(() => tab("Report"));
    expect(document.body.textContent).not.toMatch(/Team|Stop team/);
    expect(listRuns).not.toHaveBeenCalled();
  });
  it("answers a question from its tile, bound to the question that stood there", async () => {
    const sendMessage = vi.fn(async (..._: unknown[]) => ({ mode: "answer", message_id: "m" }));
    await page(t.lead, [t.working, t.asks], { sendMessage });
    const asks = await tile("refund-copy");
    expect(asks.textContent).toContain(QUESTION);
    await press(button("Only the amount", asks)!);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    const [id, text, , askedAt] = sendMessage.mock.calls[0]!;
    expect([id, text, askedAt]).toEqual(["run-refund-copy", "Only the amount", (t.asks.pending as { asked_at: string }).asked_at]);
  });
  const archivedLead: Run = { ...t.lead, status: "input_required", state: "waiting", pending: t.asks.pending, archived_at: t.lead.created_at };
  describe.each([undefined, "run", "agent", "both"] as const)("lead archived with %s", (source) => {
    it.each([false, true])("shows a plain question with one archive explanation, worker open %s", async (opened) => {
      await page({ ...archivedLead, ...(source && { archived_with: source }) }, [t.working]);
      const worker = await tile("cart-totals");
      if (opened) await press(worker.querySelector("[data-open-worker]")!);
      const card = document.querySelector('[aria-label="The lead needs you"]')!;
      expect(card.textContent).toContain("The lead needs you");
      expect(card.textContent).toContain(QUESTION);
      const agent = source === "agent" || source === "both";
      const answer = agent ? "Its agent is archived. Unarchive the agent to answer." : "It is archived. Unarchive it to answer.";
      const write = agent ? "Its agent is archived. Unarchive the agent to write to it." : "It is archived and takes no message.";
      expect(document.body.textContent!.split(answer)).toHaveLength(opened ? 2 : 1);
      expect(document.body.textContent!.split(write)).toHaveLength(opened ? 1 : 2);
      if (opened) expect(card.textContent).toContain(QUESTION + answer);
      if (agent && opened) expect(card.querySelector("a")?.getAttribute("href")).toBe("#/agents/tech-lead");
      expect(card.classList).toContain("border");
      expect(card.classList).toContain("bg-card");
      expect(card.classList).toContain("text-card-foreground");
      expect(card.className).not.toContain("primary");
    });
  });

  it("keeps an archived lead's approval orange with both actions", async () => {
    const pending = { kind: "approval" as const, id: "ap1", tool: "bash", call_id: "call1", args_preview: "{}", requested_at: t.lead.created_at };
    await page({ ...archivedLead, pending, archived_with: "agent" }, [t.working]);
    const card = await until(() => document.querySelector('[aria-label="The lead needs you"]'));
    expect(card.classList).toContain("bg-primary");
    for (const label of ["Allow once", "Deny"]) expect(button(label, card)).toBeDefined();
  });

  it("keeps an archived worker's question on its orange tile without archive instructions", async () => {
    await page(t.lead, [{ ...t.asks, archived_at: t.asks.created_at }]);
    const worker = await tile("refund-copy");
    expect(worker.textContent).toContain(QUESTION);
    expect(worker.classList).toContain("bg-primary");
    expect(worker.textContent).not.toMatch(/Unarchive|is archived/);
  });

  it("shows an archived lead's question with no field to answer it in", async () => {
    const lead = { ...t.lead, status: "input_required", state: "waiting", pending: t.asks.pending } as Run;
    const card = () => until(() => document.querySelector('[aria-label="The lead needs you"]'));
    await page({ ...lead, archived_at: "2026-11-18T09:00:00Z" } as Run, [t.working]);
    expect((await card()).textContent).toContain(QUESTION);
    expect((await card()).querySelector("input, textarea, button")).toBeNull();
    act(() => root?.unmount()); document.body.innerHTML = "";
    await page(lead, [t.working]);
    expect((await card()).querySelector("input, textarea")).not.toBeNull();
  });
  it("says that nothing was sent when the question changed meanwhile, or this person may not answer", async () => {
    const sendMessage = vi.fn().mockRejectedValueOnce(new ClientError(412, "precondition_failed", "changed")).mockRejectedValueOnce(new ClientError(403, "forbidden", "You may not answer this run."));
    await page(t.lead, [t.asks], { sendMessage });
    const asks = await tile("refund-copy");
    await press(button("Name the items", asks)!);
    expect(asks.querySelector('[role="alert"]')?.textContent).toBe("Not sent: it no longer waits on that question.");
    await press(button("Name the items", asks)!);
    expect(asks.querySelector('[role="alert"]')?.textContent).toBe("Not sent: You may not answer this run.");
  });
  it("says on a tile, and over the wall for the lead, how a run whose model key is spent goes on", async () => {
    const spent = (run: Run) => ({ ...run, status: "input_required", state: "idle", pending: { kind: "model_key_spent", said: "The key's budget is spent.", at: "2026-11-18T10:39:00Z" } }) as Run;
    const why = "The key's budget is spent. It goes on once a message brings a new model key.";
    await page(spent(t.lead), [spent(t.asks)]);
    const worker = await tile("refund-copy");
    expect(worker.textContent).toContain("Needs you");
    expect(worker.textContent).toContain(why);
    expect(document.querySelector('[aria-label="The lead needs you"]')?.textContent).toContain(why);
  });
  it("shows no run as a worker by its labels alone, on the wall or on its own page", async () => {
    const forged = { ...t.asks, run_id: "run-forged", labels: { started_by: "lead", worker: "cart-totals" }, team: undefined } as Run;
    const getRun = vi.fn(async (id: string) => (id === "lead" ? t.lead : forged));
    await page(t.lead, [t.working, forged]);
    await until(() => tab("Team 1"));
    expect([...document.querySelectorAll("[data-worker]")].map((el) => (el as HTMLElement).dataset.worker)).toEqual(["run-cart-totals"]);
    expect(document.body.textContent).toContain("$2.78 for the team");
    await act(async () => root!.unmount()); document.body.replaceChildren();
    await page(t.lead, [forged], { getRun }, "run-forged");
    await until(() => tab("Timeline"));
    expect(getRun.mock.calls.every(([id]) => id === "run-forged")).toBe(true);
  });
  it("reads the archived workers once, for the team's cost", async () => {
    const listRuns = vi.fn(async (_n: number, _c: string | null, f: { archived?: boolean } = {}) => ({ runs: f.archived ? [t.done] : [t.working], next_cursor: null }));
    await page(t.lead, [t.working, t.done], { listRuns, stop: async () => ({}) });
    await until(() => document.body.textContent?.includes("$4.88 for the team"));
    const read = (archived: boolean) => listRuns.mock.calls.filter(([, , f]) => !!f?.archived === archived).length;
    const before = read(false);
    await press(button("Stop team")!);
    await press(button("Stop team", await until(() => document.querySelector('[role="dialog"], [role="alertdialog"], dialog')))!);
    await until(() => read(false) > before);
    expect(read(true)).toBe(1);
  });
  it("shows the task of a worker started while the page was open", async () => {
    let started = false;
    const row = (w: Run, content: string) => madeStart(w.labels!.worker!, null, { last_run_id: w.run_id, target: { kind: "start_run", input: { content }, team: { lead: "lead", name: w.labels!.worker! } } });
    const listRuns = vi.fn(async (_n: number, _c: string | null, f: { archived?: boolean } = {}) => ({ runs: f.archived ? [] : started ? [t.working, t.done] : [t.working], next_cursor: null }));
    const listTriggers = vi.fn(async () => ({ triggers: started ? [row(t.working, "Mend the **total**."), row(t.done, "Mend the form.")] : [row(t.working, "Mend the **total**.")] }));
    await page(t.lead, [t.working, t.done], { listRuns, listTriggers, stop: async () => ({}) });
    await says("cart-totals", "Mend the total.");
    started = true;
    await press(button("Stop team")!);
    await press(button("Stop team", await until(() => document.querySelector('[role="dialog"], [role="alertdialog"], dialog')))!);
    await says("address-form", "Mend the form.");
    expect(listTriggers).toHaveBeenCalledTimes(2);
  });
  it("has two of its tiles' reads under way at most, however many workers there are", async () => {
    let now = 0, most = 0;
    const workers = Array.from({ length: 5 }, (_, i) => ({ ...t.working, run_id: `run-w${i}`, team: { lead: "lead", name: `w${i}` } }) as Run);
    const plain = madeClient(t.lead, workers);
    const seen = new Set<string>();
    const getTimeline = async (id: string, opts: object) => {
      if (id === "lead") return plain.getTimeline(id, opts);
      most = Math.max(most, ++now); seen.add(id);
      await new Promise((r) => setTimeout(r, 15));
      now--;
      return plain.getTimeline(id, opts);
    };
    await page(t.lead, workers, { getTimeline });
    await until(() => seen.size === 5);
    expect(most).toBe(2);
  });
  /** The page with its clocks in the test's hand: `pass` lets that many seconds go by. */
  const clocked = async (over: Parameters<typeof madeClient>[3], act1: (pass: (seconds: number) => Promise<void>) => Promise<void>, lead = t.lead) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await page(lead, [t.done], over);
      const pass = async (seconds: number) => { for (let i = 0; i < seconds; i++) await act(async () => { await vi.advanceTimersByTimeAsync(1_000); }); };
      await pass(1);
      await act1(pass);
    } finally { vi.useRealTimers(); }
  };
  it("says that a worker did not start once its start is refused, while the lead sleeps on", async () => {
    let refused = false;
    const listTriggers = vi.fn(async () => ({ triggers: [madeStart("stock", refused ? "No computer was free." : null)] }));
    await clocked({ listTriggers }, async (pass) => {
      const state = () => document.querySelector<HTMLElement>('[data-start="start-stock"]')?.dataset.state;
      expect(state()).toBe("starting");
      const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
      const seen = listTriggers.mock.calls.length;
      await pass(20);
      expect(listTriggers.mock.calls.length, "a hidden page asks nothing").toBe(seen);
      hidden.mockRestore();
      refused = true;
      await pass(6);
      expect(state()).toBe("not_started");
      const read = listTriggers.mock.calls.length;
      await pass(20);
      expect(listTriggers.mock.calls.length - read, "not on the clock once nothing starts").toBeLessThanOrEqual(1);
    });
  });
  it("says that a start is under way, and that it was refused, while the lead works on", async () => {
    const began = madeStart("address-form", null, { last_run_id: "run-address-form" });
    let row = [began];
    const listTriggers = vi.fn(async () => ({ triggers: row }));
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    await clocked({ listTriggers }, async (pass) => {
      expect(listTriggers, "a page opened in a hidden tab reads its tasks").toHaveBeenCalled();
      const seen = listTriggers.mock.calls.length;
      await pass(40);
      expect(listTriggers.mock.calls.length, "and nothing more while it is hidden").toBe(seen);
      hidden.mockRestore();
      const state = () => document.querySelector<HTMLElement>('[data-start="start-stock"]')?.dataset.state;
      row = [began, madeStart("stock", null)];
      await pass(16);
      expect(state()).toBe("starting");
      row = [began, madeStart("stock", null, { disabled: { at: "2026-11-18T10:00:00Z", reason: "agent_archived", detail: "The agent Coder is archived: unarchive it, then turn the trigger on." } })];
      await pass(6);
      expect(state()).toBe("not_started");
      expect(document.body.textContent).toContain("Its agent was archived before it could start.");
    }, { ...t.lead, status: "working", state: "working", ended_at: null, wake: undefined } as Run);
  });
  it("keeps a worker archived while the page is open, and its cost", async () => {
    let archived = false;
    const listRuns = async (_n: number, _c: string | null, f: { archived?: boolean } = {}) => ({ runs: !!f.archived === archived ? [t.done] : [], next_cursor: null });
    await clocked({ listRuns }, async (pass) => {
      expect(document.body.textContent).toContain("$3.04 for the team");
      archived = true;
      await pass(20);
      expect(document.querySelectorAll('[data-worker="run-address-form"]')).toHaveLength(1);
      expect(document.body.textContent).toContain("$3.04 for the team");
    });
  });
  it("shows an open worker once while its answer is typed on its tile, and gives its page's tabs ids of their own", async () => {
    await page(t.lead, [t.asks, t.working]);
    const asks = await tile("refund-copy");
    await press(asks.querySelector("[data-open-worker]")!);
    await until(() => document.querySelector('aside[aria-label="Worker"] [role="tab"]'));
    await act(async () => (asks.querySelector("input") as HTMLElement).focus());
    expect(document.querySelectorAll('[data-worker="run-refund-copy"]')).toHaveLength(1);
    const ids = [...document.querySelectorAll('[role="tab"], [role="tabpanel"]')].map((el) => el.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
  it("reads again what a busy server refused, so a tile read once never stays empty", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const good = madeClient(t.lead, [t.done]);
      const busy = <A extends unknown[], R>(read: (...args: A) => Promise<R>, only: (...args: A) => boolean = () => true) => {
        let refused = false;
        return async (...args: A) => { if (!refused && only(...args)) { refused = true; throw new ClientError(429, "rate_limited", "busy", true); } return read(...args); };
      };
      await page(t.lead, [t.done], {
        listTriggers: busy(async () => ({ triggers: [madeStart("stock", "No computer was free.")] })),
        listRuns: busy(good.listRuns, (_n, _c, f) => f?.archived === true),
        getTimeline: busy(good.getTimeline, (id) => id === "run-address-form"),
        listFiles: busy(good.listFiles, (id) => id === "run-address-form"),
      });
      for (let i = 0; i < 12; i++) await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      const words = document.body.textContent ?? "";
      expect(words).toContain("Pull request 209 is merged.");
      expect(words).toContain("out/change.patch");
      expect(words).toContain("No computer was free.");
    } finally { vi.useRealTimers(); }
  });
  it("shows a worker that did not start, with its reason, and reads that once", async () => {
    const listTriggers = vi.fn(async () => ({ triggers: [madeStart("stock", "No computer was free."), madeStart("cart-totals", "An older try.")] }));
    await page(t.lead, [t.working], { listTriggers });
    const did = await until(() => document.querySelector('[data-start="start-stock"]'));
    expect(did.textContent).toContain("Needs you");
    expect(did.textContent).toContain("No computer was free.");
    expect(document.querySelectorAll("[data-start]")).toHaveLength(1);
    expect(listTriggers).toHaveBeenCalledTimes(1);
  });
  it.each([["large", 1], ["middle", 5], ["small", 13]] as const)("says why a worker did not start in red, on %s tiles", async (size, n) => {
    const listTriggers = vi.fn(async () => ({ triggers: [madeStart("stock", "No computer was free.")] }));
    await page(t.lead, Array.from({ length: n }, (_, i) => ({ ...t.working, run_id: `run-w${i}`, team: { lead: "lead", name: `w${i}` } }) as Run), { listTriggers });
    const did = await until(() => document.querySelector('[data-start="start-stock"]'));
    expect((await tile("w0")).parentElement!.dataset.size).toBe(size);
    const why = [...did.querySelectorAll("p")].find((p) => p.textContent === "No computer was free.")!;
    expect([...why.classList].filter((c) => /warning|destructive|muted/.test(c))).toEqual(["text-destructive-text"]);
  });
  it("opens a worker beside the wall, and Team goes back", async () => {
    await page(t.lead, [t.working, t.done]);
    await press((await tile("cart-totals")).querySelector("[data-open-worker]")!);
    const worker = await until(() => document.querySelector('aside[aria-label="Worker"]'));
    await press(button("Team", worker)!);
    expect(document.querySelector('aside[aria-label="Worker"]')).toBeNull();
    await wentBack();
  });
  it("closes the open worker on the browser's Back, and stays on the lead's page", async () => {
    history.replaceState(null, "", "#/runs/lead");
    await page(t.lead, [t.working, t.done]);
    const beside = () => document.querySelector('aside[aria-label="Worker"]');
    const added = vi.spyOn(history, "pushState");
    await press((await tile("cart-totals")).querySelector("[data-open-worker]")!);
    await until(beside);
    await press((await tile("address-form")).querySelector("[data-open-worker]")!);
    await until(() => beside()?.textContent?.includes("address-form"));
    expect(added, "one step, however many workers were looked at").toHaveBeenCalledTimes(1);
    added.mockRestore();
    await act(async () => { history.back(); });
    await until(() => !beside());
    expect(location.hash).toBe("#/runs/lead");
    await act(async () => { history.forward(); });
    await until(beside);
    // Pressed twice before the browser has gone back, it is still one step: a second one would leave the run.
    const back = vi.spyOn(history, "back"), team = button("Team", beside()!)!;
    await act(async () => { team.click(); team.click(); });
    expect(back).toHaveBeenCalledTimes(1);
    back.mockRestore();
    await wentBack();
    expect(beside()).toBeNull();
  });
  it("heads a worker's page with its name, and shows no trigger as what started it", async () => {
    const real = { ...t.working, title: "Schedule worker 2acc4616fd19", trigger: { id: "trg_2acc4616fd19" } } as Run;
    await page(t.lead, [real]);
    await press((await tile("cart-totals")).querySelector("[data-open-worker]")!);
    const heading = await until(() => document.querySelector('aside[aria-label="Worker"] h2'));
    expect(heading.textContent).toBe("cart-totals");
    expect(document.body.textContent).not.toContain("2acc4616fd19");
  });
  it("says how long a worker that is done ran, not how long ago it began", async () => {
    await page(t.lead, [t.done, t.working]);
    expect((await tile("address-form")).textContent).toContain("ran 47 min");
    expect((await tile("cart-totals")).textContent).toContain("57 min");
    expect((await tile("cart-totals")).textContent).not.toContain("ran ");
  });
  it("counts its workers by three words, and a word shows all it stands for", async () => {
    history.replaceState(null, "", "#/runs/lead");
    const stop = (name: string, pending: object) => ({ ...t.working, run_id: `run-${name}`, team: { lead: "lead", name }, status: "input_required", state: "idle", pending: { kind: "stopped", ...pending } }) as unknown as Run;
    await page(t.lead, [t.working, t.asks, t.failed, t.asleep, t.done, stop("stopped-one", {}), stop("broken-one", { broke_off: true, message: "The model stopped answering." }),
      { ...t.working, run_id: "run-paused-one", team: { lead: "lead", name: "paused-one" }, status: "paused", state: "idle" } as unknown as Run,
      { ...t.working, run_id: "run-idle-one", team: { lead: "lead", name: "idle-one" }, state: "idle", idle_paused: true } as unknown as Run,
      { ...t.working, run_id: "run-queued-one", team: { lead: "lead", name: "queued-one" }, status: "queued" } as unknown as Run]);
    await tile("cart-totals");
    const counts = () => [...document.querySelectorAll('[aria-label="Workers by state"] button')];
    expect(counts().map((b) => b.textContent)).toEqual(["10 all", "4 needs you", "2 working", "4 resting"]);
    await says("broken-one", "The model stopped answering.");
    await says("idle-one", "A message wakes it.");
    await says("queued-one", "It hasn't begun yet.");
    await press(counts()[1]!);
    expect([...document.querySelectorAll<HTMLElement>("[data-worker]")].map((e) => e.dataset.worker).sort()).toEqual(["run-broken-one", "run-paused-one", "run-refund-copy", "run-tax-rounding"]);
  });
  it("a large tile says that its worker hasn't begun, or was cancelled", async () => {
    await page(t.lead, [{ ...t.working, status: "queued", cost: { ...t.working.cost!, usd: null } } as Run, { ...t.failed, status: "cancelled", error: null } as Run]);
    expect((await tile("cart-totals")).textContent).toContain("It hasn't begun yet.");
    expect((await tile("cart-totals")).textContent).not.toContain("Unknown");
    expect((await tile("tax-rounding")).textContent).toContain("It was cancelled.");
  });
  it.each([["large", 4], ["middle", 6], ["small", 13]] as const)("shows a used-up model login amber, a broken turn and a failed run red, and a stopped one in no colour, on %s tiles", async (size, n) => {
    const stop = (name: string, pending: object) => ({ ...t.working, run_id: `run-${name}`, team: { lead: "lead", name }, status: "input_required", state: "idle", pending: { kind: "stopped", ...pending } }) as unknown as Run;
    const used = stop("used-up", { reason: "plan_limit_reached", message: "The plan's limit is reached." });
    const broke = stop("broken-one", { broke_off: true, message: "The model stopped answering." });
    const others = Array.from({ length: n - 4 }, (_, i) => ({ ...t.working, run_id: `run-w${i}`, team: { lead: "lead", name: `w${i}` } }) as Run);
    await page(t.lead, [used, broke, t.failed, stop("held-one", {}), ...others]);
    const colours = (el: Element) => [...el.classList].filter((c) => /warning|destructive|muted/.test(c));
    const looks = async (name: string, words: string) => {
      const at = await tile(name);
      const sentence = [...at.querySelectorAll("p")].find((p) => p.textContent === words)!;
      return { border: colours(at), mark: colours(at.querySelector(".caps")!), sentence: colours(sentence) };
    };
    const red = { border: ["border-destructive/60"], mark: ["text-destructive-text"], sentence: ["text-destructive-text"] };
    expect((await tile("used-up")).parentElement!.dataset.size).toBe(size);
    expect(await looks("used-up", "The plan's limit is reached.")).toEqual({ border: ["border-warning/60"], mark: ["text-warning-text"], sentence: ["text-warning-text"] });
    expect((await tile("used-up")).outerHTML).not.toContain("destructive");
    expect(await looks("broken-one", "The model stopped answering.")).toEqual(red);
    expect(await looks("tax-rounding", "The package registry did not answer.")).toEqual(red);
    expect(await looks("held-one", "It was stopped. Write to it to go on.")).toEqual({ border: [], mark: ["text-muted-foreground"], sentence: size === "large" ? [] : ["text-muted-foreground"] });
  });
  it.each([["large", 3], ["small", 13]] as const)("shows an escalated run, and one that couldn't be woken, amber as their badges are, on %s tiles", async (size, n) => {
    const of = (name: string, over: object) => ({ ...t.working, run_id: `run-${name}`, team: { lead: "lead", name }, state: "idle", ...over }) as unknown as Run;
    const escalated = of("escalated-one", { status: "failed", error: { code: "escalated", message: "The two totals differ.", retryable: false } });
    const missed = of("missed-one", { status: "completed", wake_missed: { at: "2026-11-18T10:39:00Z", reason: "The run's plan is used up." } });
    await page(t.lead, [escalated, missed, ...Array.from({ length: n - 2 }, (_, i) => ({ ...t.working, run_id: `run-w${i}`, team: { lead: "lead", name: `w${i}` } }) as Run)]);
    for (const name of ["escalated-one", "missed-one"]) {
      const at = await tile(name);
      expect(at.parentElement!.dataset.size).toBe(size);
      expect(at.getAttribute("data-state")).toBe("failed");
      expect(at.outerHTML, name).not.toContain("destructive");
      expect(at.className).toContain("border-warning/60");
    }
  });
  it("gives no time for a worker its lead stopped: when it stopped isn't known", async () => {
    const stopped = { ...t.working, status: "input_required", state: "idle", pending: { kind: "stopped", by_team: true } } as unknown as Run;
    await page(t.lead, [stopped, t.asleep]);
    const about = (await tile("cart-totals")).lastElementChild!;
    await says("cart-totals", "Stopped by its lead");
    expect(about.textContent).toBe("coder · $1.84 reported");
    expect((await tile("currency-switch")).lastElementChild!.textContent).toContain("48 min");
  });
  it("says that a resting lead needs you while a worker waits for you and no other works", async () => {
    history.replaceState(null, "", "#/runs/lead");
    const waits = { ...t.asks, pending: { kind: "approval", id: "ap1", tool: "bash", args_preview: "{}", requested_at: new Date().toISOString() } } as unknown as Run;
    const header = () => document.querySelector("[data-title-block]")!.textContent!;
    await page(t.lead, [waits, t.done]);
    await until(() => header().includes("One of its workers waits for you."));
    expect(header()).toContain("Needs you");
    act(() => root?.unmount());
    await page(t.lead, [waits, t.working]);
    await tile("cart-totals");
    expect(header()).toContain("Resting");
    expect(header()).not.toContain("Needs you");
  });
  it("asks for an approval with its buttons before the field for a reason", async () => {
    const pending = { kind: "approval", id: "ap1", tool: "bash", args_preview: '{"command":"npm test"}', requested_at: new Date().toISOString() };
    await page(t.lead, [{ ...t.asks, pending } as unknown as Run]);
    const asks = await tile("refund-copy");
    const field = asks.querySelector("textarea")!;
    for (const words of ["Allow once", "Deny"]) expect(button(words, asks)!.compareDocumentPosition(field) & Node.DOCUMENT_POSITION_FOLLOWING, words).toBeTruthy();
  });
  it("gives an asking tile no more columns on a phone than the wall has there, whatever the tiles' size", async () => {
    // Without a width before them, as on a phone: a wider span would add a column of no width, and the next tile would stand in it.
    const count = (el: Element, name: RegExp) => Number([...el.classList].map((c) => name.exec(c)?.[1]).find(Boolean) ?? 1);
    const seen: unknown[] = [];
    for (const n of [3, 5, 13]) {
      await page(t.lead, [t.asks, ...Array.from({ length: n - 1 }, (_, i) => ({ ...t.working, run_id: `run-w${i}`, team: { lead: "lead", name: `w${i}` } }) as Run)]);
      const asks = await tile("refund-copy"), wall = asks.parentElement!;
      const columns = count(wall, /^grid-cols-(\d+)$/);
      seen.push([wall.dataset.size, columns, asks.classList.contains("col-span-full") ? columns : count(asks, /^col-span-(\d+)$/), asks.classList.contains("md:col-span-2") || asks.classList.contains("col-span-2")]);
      await act(async () => root!.unmount()); document.body.replaceChildren();
    }
    expect(seen).toEqual([["large", 1, 1, true], ["middle", 2, 2, true], ["small", 4, 4, true]]);
  });
  it("takes no press on an answer for half a second after the answers moved, and leaves the keyboard's through", async () => {
    let clock = 10_000;
    const now = vi.spyOn(performance, "now").mockImplementation(() => clock);
    const tap = (el: Element) => act(async () => { el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 })); });
    const approval = (id: string) => ({ ...t.working, status: "input_required", state: "waiting", pending: { kind: "approval", id, tool: "email_send", args_preview: "{}", requested_at: new Date().toISOString() } }) as unknown as Run;
    let team: Run[] = [t.working, t.asks];
    const listRuns = async (_n: number, _c: string | null, f: { archived?: boolean } = {}) => ({ runs: f.archived ? [] : team, next_cursor: null });
    const sendMessage = vi.fn(async (..._: unknown[]) => ({ mode: "answer", message_id: "m" }));
    const answerApproval = vi.fn(async (..._: unknown[]) => ({}));
    try {
      await page(t.lead, team, { listRuns, sendMessage, answerApproval });
      expect((await tile("refund-copy")).previousElementSibling).toBeNull();
      // The wall just opened: its answers have to stand first, too.
      clock += 100;
      await tap(button("Only the amount")!);
      expect(sendMessage).not.toHaveBeenCalled();
      clock += 500;
      // Another worker asks meanwhile, which the read after this answer shows: its approval stands where the answers were.
      team = [approval("a1"), t.asks];
      await tap(button("Only the amount")!);
      expect(sendMessage).toHaveBeenCalledTimes(1);
      await until(() => button("Allow once"));
      expect((await tile("cart-totals")).previousElementSibling).toBeNull();
      await tap(button("Allow once")!);
      clock += 499;
      await tap(button("Allow once")!);
      expect(answerApproval).not.toHaveBeenCalled();
      clock += 1;
      team = [approval("a2"), t.asks];
      await tap(button("Allow once")!);
      expect(answerApproval.mock.calls.map((c) => c.slice(1, 3))).toEqual([["a1", "allow"]]);
      // Its next approval comes into the same place: the second press of a double one is not for it.
      await until(() => button("Allow once"));
      await tap(button("Allow once")!);
      expect(answerApproval).toHaveBeenCalledTimes(1);
      await press(button("Allow once")!);
      expect(answerApproval.mock.calls.map((c) => c[1])).toEqual(["a1", "a2"]);
    } finally { now.mockRestore(); }
  });
  it("asks once before it stops the whole team, also while the lead itself sleeps", async () => {
    const stop = vi.fn(async (_id: string) => ({}));
    await page(t.lead, [t.working], { stop });
    await press(await until(() => button("Stop team")));
    expect(stop).not.toHaveBeenCalled();
    const dialog = await until(() => document.querySelector('[role="dialog"], [role="alertdialog"], dialog'));
    await press(button("Stop team", dialog)!);
    expect(stop.mock.calls.map(([id]) => id)).toEqual(["lead"]);
  });
  it("offers to stop a team whose workers are all done while its lead sleeps, and not once the lead is done too", async () => {
    await page(t.lead, [t.done]);
    await until(() => button("Stop team"));
    await act(async () => root!.unmount()); document.body.replaceChildren();
    await page({ ...t.lead, wake: undefined } as Run, [t.done]);
    await until(() => tab("Team 1"));
    expect(button("Stop team")).toBeUndefined();
  });
  it("shows a worker the way back to its lead only where the lead's run may be read", async () => {
    const back = () => [...document.querySelectorAll("a")].find((a) => a.textContent?.startsWith("Team:"));
    await page(t.lead, [t.working], {}, "run-cart-totals");
    expect((await until(back)).getAttribute("href")).toBe("#/runs/lead");
    // On a narrow screen a long name is cut, and the link keeps its place.
    expect(back()!.classList).toContain("min-w-24");
    const name = [...back()!.parentElement!.children].at(-1)!;
    expect([name.textContent, name.getAttribute("title")]).toEqual(["cart-totals", "cart-totals"]);
    expect(name.classList).toContain("truncate");
    expect(name.classList).not.toContain("shrink-0");
    await act(async () => root!.unmount()); document.body.replaceChildren();
    await page(t.lead, [t.working], { getRun: async (id: string) => { if (id === "lead") throw new ClientError(404, "not_found", "No such run"); return t.working; } }, "run-cart-totals");
    await until(() => tab("Timeline"));
    expect(back()).toBeUndefined();
  });
  it("opens a mission lead on the Team tab even before the first specialist worker spawns", async () => {
    const missionLead = {
      ...t.lead,
      agent_id: "team-lead",
      status: "working",
      state: "working",
      ended_at: null,
      wake: undefined,
      team: { workers: 0 },
      mission: { title: "Ship Atlas", goal: "Deliver Atlas.", project_id: "atlas", lead_agent_id: "team-lead", created_at: t.lead.created_at },
      project_id: "atlas",
    } as Run;
    await page(missionLead, []);
    expect((await until(() => tab("Team 0"))).getAttribute("aria-selected")).toBe("true");
    expect(document.body.textContent).toContain("Team lead is planning and spinning up specialist agents");
    expect(document.body.textContent).toContain("team lead");
    expect(document.body.textContent).not.toMatch(/commander|mission control/i);
    expect(button("Stop team")).toBeDefined();
    const projectLink = [...document.querySelectorAll("a")].find((a) => a.getAttribute("href") === "#/projects/atlas");
    expect(projectLink).toBeDefined();
  });
});
