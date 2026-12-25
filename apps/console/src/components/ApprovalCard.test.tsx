import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { ApprovalCard, type ApprovalCardProps } from "./ApprovalCard";
import type { PendingApproval } from "@/lib/v2";

// The card a run waiting on a tool call's approval shows: the tool, its arguments, what a call costs, an optional note
// sent with Deny, and Allow and Deny. One answer is one POST, however fast the clicks come.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; });

const PENDING: PendingApproval = { kind: "approval", id: "ap_0123456789abcdef", tool: "monid.run", call_id: "call_1", args_preview: "{\"actor\":\"web-search\",\"input\":{\"query\":\"Contoso Freight\"}}", requested_at: "2026-11-04T10:00:00.000Z", price: 0.02 };

function mount(p: Partial<ApprovalCardProps> = {}) {
  const answers: { decision: string; note?: string; confirmed?: true }[] = [];
  let release: (v: string | null) => void = () => {};
  const held = { on: false };
  const onAnswer: ApprovalCardProps["onAnswer"] = (decision, note, confirmed) => {
    answers.push({ decision, ...(note !== undefined ? { note } : {}), ...(confirmed ? { confirmed } : {}) });
    return held.on ? new Promise((r) => { release = r; }) : Promise.resolve(null);
  };
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const render = (q: Partial<ApprovalCardProps> = {}) => act(() => root!.render(createElement(ApprovalCard, { pending: PENDING, onAnswer, ...p, ...q })));
  render();
  const button = (name: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === name)!;
  const settle = async () => { for (let i = 0; i < 5; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
  const type = async (text: string) => {
    const box = host.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, text); box.dispatchEvent(new Event("input", { bubbles: true })); });
  };
  return { host, answers, button, settle, type, render, hold: () => { held.on = true; }, release: (v: string | null) => act(async () => { release(v); }) };
}

describe("ApprovalCard", () => {
  it("says why a call its setting allows asks, as a sentence above its arguments, never among them", () => {
    const send: PendingApproval = { kind: "approval", id: "ap_send", tool: "email_send", call_id: "call_6", args_preview: "{\"to\":[\"ana@example.com\"],\"subject\":\"Note 6\",\"text\":\"Note 6.\"}", asks_because: "this run has sent 5 emails", requested_at: "2026-11-04T10:00:00.000Z" };
    for (const compact of [false, true]) {
      const { host } = mount({ pending: send, compact });
      const why = [...host.querySelectorAll("p")].find((p) => p.textContent?.startsWith("Asks because"));
      expect(why?.textContent, compact ? "on Mission Control's strip" : "on the run page").toBe("Asks because this run has sent 5 emails.");
      const args = host.querySelector("pre")!;
      expect(why!.compareDocumentPosition(args) & Node.DOCUMENT_POSITION_FOLLOWING, "above the arguments' box").toBeTruthy();
      expect(args.textContent).not.toMatch(/asked_because|Asks because/);
      act(() => root?.unmount()); document.body.innerHTML = "";
    }
    // A call that asks by its setting says no reason.
    expect(mount().host.textContent).not.toContain("Asks because");
  });

  it("an ACP agent's call reads as what it does (the server's summary, newlines kept) above the agent's own arguments, as the server masked them", () => {
    const acp: PendingApproval = { kind: "approval", id: "ap_acp", tool: "acp_execute", call_id: "call_7", args_preview: "{\"CommandLine\":\"curl -H 'Authorization: Bearer [redacted]' https://example.test/a\\nls -la\",\"WaitMsBeforeAsync\":500}", summary: "curl -H 'Authorization: Bearer [redacted]' https://example.test/a\nls -la", requested_at: "2026-11-04T10:00:00.000Z" };
    for (const compact of [false, true]) {
      const { host } = mount({ pending: acp, compact });
      const does = host.querySelector("[aria-label='acp_execute does']");
      expect(does?.textContent, compact ? "on the race page and the strip" : "on the run page").toBe("curl -H 'Authorization: Bearer [redacted]' https://example.test/a\nls -la");
      const args = host.querySelector("[aria-label='acp_execute arguments']")!;
      expect(does!.compareDocumentPosition(args) & Node.DOCUMENT_POSITION_FOLLOWING, "above the arguments").toBeTruthy();
      expect(args.textContent).toBe("CommandLine: curl -H 'Authorization: Bearer [redacted]' https://example.test/a\nls -la\nWaitMsBeforeAsync: 500");
      expect(host.textContent).not.toMatch(/toolCallId|"title"|"kind"/);
      act(() => root?.unmount()); document.body.innerHTML = "";
    }
    // A call with no arguments of the agent's own (Cursor's: its title says what it runs) shows no empty block.
    const { host } = mount({ pending: { ...acp, args_preview: "{}", summary: "python3 fib.py" } });
    expect(host.querySelector("[aria-label='acp_execute does']")?.textContent).toBe("python3 fib.py");
    expect(host.querySelector("[aria-label='acp_execute arguments']")).toBeNull();
  });

  it("names the tool, shows its arguments in a block of their own that scrolls, and what a call costs", () => {
    const { host } = mount();
    expect(host.querySelector("[aria-label='Approval required']")).toBeTruthy();
    expect(host.textContent).toContain("monid.run");
    const args = host.querySelector("pre")!;
    expect(args.textContent).toBe("actor: web-search\ninput: {\"query\":\"Contoso Freight\"}");
    // Never wider than the page at 375 px: the block scrolls in its own box, and long words break.
    expect(args.className).toMatch(/overflow-auto/);
    expect(args.className).toMatch(/max-h-/);
    expect(args.className).toMatch(/break-all/);
    expect(host.textContent).toContain("Costs $0.02 per call");
  });

  it("says Not metered for an unpriced call, and no price line when the tool names none", () => {
    const { host, render } = mount({ pending: { ...PENDING, price: "not metered" } });
    expect(host.textContent).toContain("Not metered");
    const { price: _gone, ...unpriced } = PENDING;
    render({ pending: unpriced });
    expect(host.textContent).not.toMatch(/Costs|Not metered/);
  });

  it("Allow answers allow with no note, once, however many clicks land before the answer", async () => {
    const page = mount();
    page.hold();
    await act(async () => { page.button("Allow once").click(); page.button("Allow once").click(); page.button("Deny").click(); });
    expect(page.answers).toEqual([{ decision: "allow" }]);
    expect(page.button("Allow once").disabled).toBe(true);
    expect(page.button("Deny").disabled).toBe(true);
    await page.release(null);
    await page.settle();
    expect(page.answers).toHaveLength(1);
    expect(page.host.textContent).toContain("Allowed. The run goes on.");
  });

  it("Deny sends the note the agent reads, trimmed; an empty one is not sent", async () => {
    const page = mount();
    await page.type("  Use the cached list instead.  ");
    await act(async () => { page.button("Deny").click(); });
    await page.settle();
    expect(page.answers).toEqual([{ decision: "deny", note: "Use the cached list instead." }]);
    expect(page.host.textContent).toContain("Denied. The agent reads why and goes on.");
    const again = mount();
    await again.type("   ");
    await act(async () => { again.button("Deny").click(); });
    expect(again.answers).toEqual([{ decision: "deny" }]);
  });

  it("caps the note at the server's 2000 characters", () => {
    const { host } = mount();
    expect(host.querySelector("textarea")!.maxLength).toBe(2000);
  });

  it("a refused answer is said in words and the buttons come back", async () => {
    const page = mount({ onAnswer: async () => "The run was stopped while this call waited, so the call was withdrawn. It never ran." });
    await act(async () => { page.button("Allow once").click(); });
    await page.settle();
    expect(page.host.querySelector("[role='alert']")?.textContent).toBe("The run was stopped while this call waited, so the call was withdrawn. It never ran.");
    expect(page.button("Allow once").disabled).toBe(false);
  });

  it("compact, for the Needs you strip: the same tool, arguments and buttons, the arguments in a shorter block", () => {
    const { host, button } = mount({ compact: true, heading: createElement("span", null, "Invoice checker") });
    expect(host.textContent).toContain("Invoice checker");
    expect(host.textContent).toContain("monid.run");
    expect(host.querySelector("pre")!.className).toMatch(/max-h-28/);
    expect(button("Allow once")).toBeTruthy();
    expect(button("Deny")).toBeTruthy();
  });

  it("a call its server marks destructive takes two clicks to allow: Allow once asks again, naming it, and only the second click sends the allow, confirmed; Back sends nothing", async () => {
    const page = mount({ pending: { ...PENDING, tool: "mcp:fake/delete_thing", destructive: true } as PendingApproval });
    expect(page.host.textContent).toContain("Destructive");
    await act(async () => { page.button("Allow once").click(); });
    await page.settle();
    expect(page.answers).toEqual([]);
    const confirm = page.host.querySelector("[role='alertdialog']")!;
    expect(confirm.textContent).toContain("mcp:fake/delete_thing");
    await act(async () => { page.button("Back").click(); });
    expect(page.host.querySelector("[role='alertdialog']")).toBeNull();
    expect(page.answers).toEqual([]);
    await act(async () => { page.button("Allow once").click(); });
    await act(async () => { page.button("Allow this destructive call").click(); });
    await page.settle();
    expect(page.answers).toEqual([{ decision: "allow", confirmed: true }]);
    expect(page.host.textContent).toContain("Allowed. The run goes on.");
  });

  it("closing a destructive call's second question gives the keyboard back to Allow once: Back and Esc each return focus to it", async () => {
    const page = mount({ pending: { ...PENDING, tool: "mcp:fake/delete_thing", destructive: true } as PendingApproval });
    await act(async () => { page.button("Allow once").click(); });
    expect(document.activeElement).toBe(page.button("Back"));
    await act(async () => { page.button("Back").click(); });
    expect(page.host.querySelector("[role='alertdialog']")).toBeNull();
    expect(document.activeElement).toBe(page.button("Allow once"));
    await act(async () => { page.button("Allow once").click(); });
    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(page.host.querySelector("[role='alertdialog']")).toBeNull();
    expect(document.activeElement).toBe(page.button("Allow once"));
    expect(page.answers).toEqual([]);
  });

  it("a destructive call's Deny is one click, and a call not marked destructive is allowed in one, unconfirmed", async () => {
    const page = mount({ pending: { ...PENDING, destructive: true } as PendingApproval });
    await act(async () => { page.button("Deny").click(); });
    await page.settle();
    expect(page.answers).toEqual([{ decision: "deny" }]);
    const plain = mount();
    expect(plain.host.textContent).not.toContain("Destructive");
    await act(async () => { plain.button("Allow once").click(); });
    await plain.settle();
    expect(plain.answers).toEqual([{ decision: "allow" }]);
  });
});

// A call the server can't show yet comes with no tool and no arguments: nobody can allow what they can't read.
describe("ApprovalCard, a call that can't be shown yet", () => {
  const unshown: PendingApproval = { ...PENDING, tool: "", args_preview: "" };
  for (const compact of [false, true]) for (const destructive of [undefined, true] as const) {
    it(`offers Deny alone, and Allow once the call is shown (compact=${compact}, destructive=${destructive ?? false})`, async () => {
      const { host, answers, button, settle, render } = mount({ pending: { ...unshown, ...(destructive ? { destructive } : {}) }, compact });
      expect(host.textContent).toContain("can't be shown yet");
      expect([...host.querySelectorAll("button")].map((b) => b.textContent?.trim())).toEqual(["Deny"]);
      render({ pending: { ...PENDING, ...(destructive ? { destructive } : {}) }, compact });
      expect(host.textContent).not.toContain("can't be shown yet");
      expect(button("Allow once")).toBeTruthy();
      render({ pending: { ...unshown, ...(destructive ? { destructive } : {}) }, compact });
      expect(button("Allow once")).toBeUndefined();
      await act(async () => { button("Deny").click(); });
      await settle();
      expect(answers).toEqual([{ decision: "deny" }]);
    });
  }
});
