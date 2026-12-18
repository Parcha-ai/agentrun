import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { KeysPage } from "./KeysPage";
import { createClient } from "@/lib/client";
import { when } from "@/lib/format";
import { type KeyIn, servedKey } from "@/test/keys";
import type { ToolKey, ToolKeys } from "@/lib/v2";

// A saved key's check (GET /v2/settings/tool-keys' `check` on each key): accepted by its provider, with when; not
// checked, with why in the server's words and when it last tried, if it did; nothing when there is no check. A key its
// provider refuses is never saved: the PUT's 422 says so at the field, and the row is not set.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** An obvious fake: no key anywhere. */
const FAKE = "not-a-real-key-0123456789";
const AT = "2026-11-03T21:40:00.000Z";
const NOT_ANSWERED = "the provider would not answer the check (403); the key may still work for its tools";

const monid = (check: unknown, set = true): ToolKey =>
  servedKey({ id: "monid", kind: "tool", label: "Monid", fields: [{ name: "MONID_API_KEY", set, source: set ? "console" : null, changed_at: set ? "2026-11-09T09:00:00Z" : null }], unlocks: ["monid.discover"], harnesses: ["pi"], ...(check === undefined ? {} : { check }) } as KeyIn);
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
function server(key: ToolKey, write?: () => Response) {
  const fetch = (async (_url: string, init?: RequestInit) => ((init?.method ?? "GET") === "GET" ? json(200, { keys: [key], reenter: null } satisfies ToolKeys) : write!())) as typeof globalThis.fetch;
  return createClient({ fetch });
}

let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; });
async function open(v2: ReturnType<typeof createClient>) {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(createElement(KeysPage, { v2, writable: true })));
  const settle = async () => { for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
  await settle();
  return { host, settle, text: () => host.textContent ?? "" };
}

describe("KeysPage, a saved key's check", () => {
  it("accepted: the provider accepted this key, and when", async () => {
    const page = await open(server(monid({ state: "accepted", at: AT })));
    expect(page.text()).toContain(`Monid accepted this key · ${when(AT)}`);
  });

  it("not checked, with when it tried: the reason in the server's words, then when", async () => {
    const page = await open(server(monid({ state: "not_checked", reason: NOT_ANSWERED, at: AT })));
    expect(page.text()).toContain(`Not checked: ${NOT_ANSWERED} · ${when(AT)}`);
  });

  it("not checked, never tried: the reason alone", async () => {
    const page = await open(server(monid({ state: "not_checked", reason: NOT_ANSWERED })));
    expect(page.text()).toContain(`Not checked: ${NOT_ANSWERED}`);
    expect(page.text()).not.toContain(`${NOT_ANSWERED} ·`);
  });

  it("no check, null or absent, says nothing of one", async () => {
    for (const check of [null, undefined]) {
      const page = await open(server(monid(check)));
      expect(page.text()).not.toMatch(/accepted this key|Not checked/);
      act(() => root?.unmount()); document.body.innerHTML = "";
    }
  });

  // What a run's request last heard the key's provider say of it (`run_refusal`): the check, which costs nothing, cannot
  // see an account's credit, so a key it accepted reads so once a run is refused on it.
  const CREDIT = "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.";
  const anthropic = (run_refusal: ToolKey["run_refusal"] | undefined): ToolKey =>
    servedKey({ id: "anthropic", kind: "model", label: "Anthropic", fields: [{ name: "ANTHROPIC_API_KEY", set: true, source: "console", changed_at: "2026-11-30T20:01:00Z" }], unlocks: [], harnesses: ["pi"], check: { state: "accepted", at: AT }, ...(run_refusal === undefined ? {} : { run_refusal }) } as KeyIn);

  it("a run refused for the key's credit: beside the check, the provider's words and when, what to do, and the run", async () => {
    const page = await open(server(anthropic({ kind: "no_credit", status: 400, words: CREDIT, at: "2026-11-30T20:02:00.000Z", run_id: "01a22e0c-f804" })));
    expect(page.text()).toContain(`Anthropic accepted this key · ${when(AT)}`);
    const said = page.host.querySelector('[role="status"]')!;
    expect(said.textContent).toBe(`Anthropic refused a run's request on this key · ${when("2026-11-30T20:02:00.000Z")}: ${CREDIT} Its account is out of credit: add credit, or replace the key. Open the run`);
    expect(said.querySelector("a")!.getAttribute("href")).toBe("#/runs/01a22e0c-f804");
  });

  it("a run whose key itself was refused says to replace it", async () => {
    const page = await open(server(anthropic({ kind: "refused", status: 401, words: "invalid x-api-key", at: "2026-11-30T19:58:00.000Z", run_id: "run-9" })));
    expect(page.host.querySelector('[role="status"]')!.textContent).toContain(": invalid x-api-key The key itself was refused: replace it.");
  });

  it("a refusal that said no words (a 401 with no body) is said by its status, never as a colon with nothing after it", async () => {
    const page = await open(server(anthropic({ kind: "refused", status: 401, words: "", at: "2026-11-30T19:58:00.000Z", run_id: "run-10" })));
    const said = page.host.querySelector('[role="status"]')!;
    expect(said.textContent).toBe(`Anthropic refused a run's request on this key · ${when("2026-11-30T19:58:00.000Z")}, with status 401 and no message. The key itself was refused: replace it. Open the run`);
    expect(said.querySelector("a")!.getAttribute("href")).toBe("#/runs/run-10");
    act(() => root?.unmount()); document.body.innerHTML = "";
    // Words of spaces alone say nothing either.
    const blank = await open(server(anthropic({ kind: "refused", status: 401, words: "  ", at: "2026-11-30T19:58:00.000Z", run_id: "run-11" })));
    expect(blank.host.querySelector('[role="status"]')!.textContent).toContain(", with status 401 and no message. The key itself was refused: replace it.");
  });

  it("no refusal, null or absent (a server that keeps none), says nothing of one", async () => {
    for (const refusal of [null, undefined]) {
      const key = anthropic(refusal);
      if (refusal === undefined) delete (key as { run_refusal?: unknown }).run_refusal;
      const page = await open(server(key));
      expect(page.text()).not.toMatch(/refused a run's request/);
      expect(page.host.querySelector('[role="status"]')).toBeNull();
      act(() => root?.unmount()); document.body.innerHTML = "";
    }
  });

  it("a key its provider refuses is not saved: the 422's message is at the field, and the row stays not set", async () => {
    const message = "Monid refused this key (401: Invalid API key format)";
    const page = await open(server(monid(null, false), () => json(422, { error: { code: "input_invalid", message, retryable: false, fields: [{ field: "values.MONID_API_KEY", reason: "refused_by_provider", message }] } })));
    const click = async (label: RegExp) => { await act(async () => { [...page.host.querySelectorAll("button")].find((b) => label.test((b.textContent ?? "").trim()))!.click(); }); await page.settle(); };
    await click(/^Paste$/);
    const input = page.host.querySelector('input[name="MONID_API_KEY"]') as HTMLInputElement;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, FAKE); input.dispatchEvent(new Event("input", { bubbles: true })); });
    await click(/^Save$/);
    expect(input.closest("label")!.querySelector('[role="alert"]')!.textContent).toBe(message);
    expect(page.text()).toContain("Missing");
    expect(page.text()).not.toMatch(/accepted this key/);
  });
});

describe("KeysPage, a 1Password row its server's host keeps", () => {
  const hostRow: ToolKey = { id: "onepassword", kind: "vault", label: "1Password", unlocks: [], harnesses: [], fields: [{ name: "OP_SERVICE_ACCOUNT_TOKEN", set: false, source: "host" }], secrets: [{ name: "vault:OP_SERVICE_ACCOUNT_TOKEN", set: false, source: null, changed_at: null }], check: null, run_refusal: null };

  it("says the host keeps it, offers no Paste, and Remove clears a token saved before", async () => {
    let removed = 0;
    const page = await open(server(hostRow, () => (removed++, new Response(null, { status: 204 }))));
    expect(page.text()).toContain("kept by the host");
    expect(page.text()).toMatch(/host keeps the 1Password connection/);
    const buttons = () => [...page.host.querySelectorAll("button")].map((b) => b.textContent);
    expect(buttons()).not.toContain("Paste");
    const remove = [...page.host.querySelectorAll("button")].find((b) => b.textContent === "Remove")!;
    act(() => remove.click());
    expect(page.text()).toContain("Remove any 1Password token saved here before the host kept the connection?");
    const confirm = [...page.host.querySelectorAll("button")].filter((b) => b.textContent === "Remove").at(-1)!;
    await act(async () => { confirm.click(); });
    await page.settle();
    expect(removed).toBe(1);
  });
});
