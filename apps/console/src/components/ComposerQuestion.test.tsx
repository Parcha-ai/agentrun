import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClientError } from "@/lib/client";
import { CAPS, madeClient, madeRun } from "@/lib/team.fixture";
import type { Run } from "@/lib/v2";
import { messageFeatures } from "@/fixtures";
import { LiveRun } from "./LiveRun";
import { NeedsYouStrip } from "./NeedsYouStrip";
import { RunDetail } from "./RunDetail";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const FIRST = "2026-11-18T10:39:00Z", SECOND = "2026-11-18T10:41:00Z";
const asks = (at: string, question = "Which page?") => madeRun("one", { status: "input_required", state: "waiting", pending: { kind: "question", question, asked_at: at } } as Partial<Run>);
const works = () => madeRun("one", { status: "working", state: "working", pending: null } as Partial<Run>);

let root: Root;
beforeEach(() => { root = createRoot(document.body.appendChild(document.createElement("div"))); });
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); vi.restoreAllMocks(); });
const box = () => document.querySelector<HTMLTextAreaElement>("#composer")!;
const type = (words: string) => act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), words); box().dispatchEvent(new Event("input", { bubbles: true })); });
const enter = (repeat = false) => act(async () => { box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, repeat })); });

describe("words typed in a run's message box", () => {
  const onMessage = vi.fn(async (..._: unknown[]) => true);
  const show = (run: Run) => act(async () => root.render(<RunDetail run={run} rows={[]} files={[]} agentName="Coder" messages={messageFeatures} harnessSteers actions={{}} onMessage={onMessage} tab="timeline" />));
  beforeEach(() => onMessage.mockClear());

  it("for one question do not go to the next by the same Enter, and go once the person sends them again", async () => {
    await show(asks(FIRST));
    await type("The refund page");
    await show(asks(SECOND, "Delete the old one?"));
    await enter();
    // A key held down is no second word from the person.
    await enter(true);
    expect(onMessage).not.toHaveBeenCalled();
    expect(box().value).toBe("The refund page");
    expect(document.querySelector("form [role=alert]")!.textContent).toBe("Not sent: what the run waits on changed while you wrote. Send again if your words still fit.");
    await enter();
    expect(onMessage.mock.calls).toEqual([["The refund page", SECOND]]);
    expect(document.querySelector("form [role=alert]")).toBeNull();
  });

  it("while it worked do not answer the question it asks meanwhile", async () => {
    await show(works());
    await type("Use the short words");
    await show(asks(FIRST));
    await enter();
    expect(onMessage).not.toHaveBeenCalled();
  });

  it("go at the first Enter when nothing changed, with the question they answer", async () => {
    await show(asks(FIRST));
    await type("The refund page");
    await show(asks(FIRST));
    await enter();
    expect(onMessage.mock.calls).toEqual([["The refund page", FIRST]]);
    // The box is empty again: words for the next question are its own.
    await show(asks(SECOND));
    await type("No");
    await enter();
    expect(onMessage.mock.calls[1]).toEqual(["No", SECOND]);
  });
});

describe("an answer sent from the run's page", () => {
  it("names its question, and one whose reply was lost is sent again as the same request", async () => {
    let now = asks(FIRST);
    const sendMessage = vi.fn(async (..._: unknown[]) => ({ mode: "answer", message_id: "m" }));
    const v2 = madeClient(now, [], { one: [] }, { sendMessage, getRun: async () => now } as never);
    await act(async () => root.render(<LiveRun v2={v2} runId="one" caps={CAPS} agentName={() => "Coder"} />));
    await vi.waitFor(() => expect(box()).toBeTruthy());
    await type("The refund page");
    // The server took it and its reply was lost; the run works on.
    sendMessage.mockImplementationOnce(async () => { now = works(); throw new TypeError("Failed to fetch"); });
    await enter();
    await vi.waitFor(() => expect(box().readOnly).toBe(false));
    await enter();
    await enter();
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2));
    expect(sendMessage.mock.calls[0]).toEqual(["one", "The refund page", expect.any(String), FIRST]);
    expect(sendMessage.mock.calls[1]).toEqual(sendMessage.mock.calls[0]);
  });

  const approval = madeRun("one", { status: "input_required", state: "waiting", pending: { kind: "approval", id: "two", tool: "email_send", args_preview: "{}", requested_at: SECOND } } as Partial<Run>);
  const stopped = madeRun("one", { status: "input_required", state: "idle", pending: { kind: "stopped" } } as Partial<Run>);
  it.each([["the next question", asks(FIRST), asks(SECOND), SECOND], ["an approval, after words sent while it worked", works(), approval, undefined], ["a run stopped since", works(), stopped, undefined]])("whose reply was lost is no answer to %s: the same words there are a new request", async (_, before, after, named) => {
    let now = before;
    const sendMessage = vi.fn(async (..._: unknown[]) => ({ mode: "answer", message_id: "m" }));
    const v2 = madeClient(now, [], { one: [] }, { sendMessage, getRun: async () => now } as never);
    await act(async () => root.render(<LiveRun v2={v2} runId="one" caps={CAPS} agentName={() => "Coder"} />));
    await vi.waitFor(() => expect(box()).toBeTruthy());
    await type("No");
    sendMessage.mockImplementationOnce(async () => { now = after; throw new TypeError("Failed to fetch"); });
    await enter();
    await vi.waitFor(() => expect(box().readOnly).toBe(false));
    await enter();
    // What it asks is held once first; a stopped run asks nothing.
    if (after !== stopped) {
      expect(sendMessage).toHaveBeenCalledTimes(1);
      await enter();
    }
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2));
    expect(sendMessage.mock.calls[1]![3]).toBe(named);
    expect(sendMessage.mock.calls[1]![2]).not.toBe(sendMessage.mock.calls[0]![2]);
  });

  it("that the server refused goes to the next question as a new request", async () => {
    let now = asks(FIRST);
    const sendMessage = vi.fn(async (..._: unknown[]) => ({ mode: "answer", message_id: "m" }));
    const v2 = madeClient(now, [], { one: [] }, { sendMessage, getRun: async () => now } as never);
    await act(async () => root.render(<LiveRun v2={v2} runId="one" caps={CAPS} agentName={() => "Coder"} />));
    await vi.waitFor(() => expect(box()).toBeTruthy());
    await type("Yes");
    sendMessage.mockImplementationOnce(async () => { now = asks(SECOND); throw new ClientError(412, "precondition_failed", "The question is no longer pending."); });
    await enter();
    await vi.waitFor(() => expect(box().readOnly).toBe(false));
    await enter();
    expect(sendMessage).toHaveBeenCalledTimes(1);
    await enter();
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2));
    expect(sendMessage.mock.calls[1]![3]).toBe(SECOND);
    expect(sendMessage.mock.calls[1]![2]).not.toBe(sendMessage.mock.calls[0]![2]);
  });
});

it("an answer typed in the Needs you list names its question", async () => {
  const onAnswer = vi.fn(async (..._: unknown[]) => null);
  await act(async () => root.render(<NeedsYouStrip asking={[asks(FIRST)]} failed={[]} live={[]} agentName={(id) => id} onAnswer={onAnswer} onRunAgain={async () => ({ started: [], problem: null })} onStop={async () => null} />));
  const field = document.querySelector<HTMLInputElement | HTMLTextAreaElement>("[data-run=one] input, [data-run=one] textarea")!;
  await act(async () => { Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, "Yes"); field.dispatchEvent(new Event("input", { bubbles: true })); });
  await act(async () => { field.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  expect(onAnswer.mock.calls).toEqual([["one", "Yes", FIRST]]);
});
