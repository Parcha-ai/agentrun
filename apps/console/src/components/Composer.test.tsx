import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { Composer, notSentWords, type Sent } from "./Composer";
import { createClient } from "@/lib/client";
import type { MessageMode } from "@/lib/runState";

const html = (mode: MessageMode, sent = false) => renderToStaticMarkup(createElement(Composer, { mode, onSend: () => {}, sent }));
const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

// The box under every run that takes a message says what sending does in plain words: never the server's own name for
// the mode (follow_up, steer, answer), which is an API word.
describe("Composer", () => {
  it("a follow-up says what it does, with no API name", () => {
    const shown = text(html("follow_up"));
    expect(shown).toContain("Ask a follow-up · Continues this run with your message; the same spend cap applies.");
    expect(shown).not.toMatch(/follow_up|new turn/);
  });

  it("each mode is named in plain words, and none shows the server's name for it", () => {
    for (const [mode, says] of [
      ["steer", "Steer the run · The agent reads it when its current step ends."],
      ["answer", "Answer the question · Answers what the agent asked; the run goes back to work."],
    ] as const) {
      const markup = html(mode);
      expect(text(markup)).toContain(says);
      expect(markup).not.toContain("<code");
    }
  });

  it("names the message box by what it does, so a screen reader says it too", () => {
    expect(html("follow_up")).toMatch(/<label[^>]*for="composer"[^>]*>Ask a follow-up<\/label>/);
    expect(html("answer")).toMatch(/<label[^>]*for="composer"[^>]*>Answer the question<\/label>/);
  });

  it("after a send, says it was sent and keeps the box named", () => {
    const markup = html("follow_up", true);
    expect(text(markup)).toContain("Ask a follow-up · Sent. It appears on the timeline when the run takes it.");
    expect(markup).toMatch(/<label[^>]*for="composer"[^>]*>Ask a follow-up<\/label>/);
  });
});

// A question another person answered first: the box names the question it showed when the words were begun, says what
// became of them, and keeps them when the run has asked something new.
describe("Composer on a question", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  let root: ReturnType<typeof createRoot> | undefined;
  afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; });

  function open(send: (text: string, askedAt?: string) => Promise<Sent>) {
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    const show = (question?: string) => act(() => root!.render(createElement(Composer, { mode: question ? "answer" : "steer", question, onSend: send })));
    const box = () => host.querySelector("textarea")!;
    const type = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), value);
      box().dispatchEvent(new Event("input", { bubbles: true }));
    });
    const submit = () => act(async () => { host.querySelector<HTMLButtonElement>('button[type="submit"]')!.click(); });
    return { show, type, submit, words: () => box().value, said: () => host.querySelector('[role="status"]')!.textContent };
  }

  /** The console's client over a server that answers its POSTs with `answers` in turn. */
  function server(...answers: [number, unknown][]) {
    const posted: { key: string; body: unknown }[] = [];
    const fetch = async (_url: unknown, init?: RequestInit) => {
      posted.push({ key: new Headers(init?.headers).get("idempotency-key")!, body: JSON.parse(String(init?.body)) });
      const [status, body] = answers.shift()!;
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    };
    const client = createClient({ fetch: fetch as typeof globalThis.fetch });
    const send = async (text: string, askedAt?: string): Promise<Sent> => {
      try {
        return (await client.sendMessage("r1", text, "k-1", askedAt)).passed_on ? { passedOn: true } : true;
      } catch (e) {
        const notSent = notSentWords(e, askedAt);
        return notSent ? { notSent } : false;
      }
    };
    return { posted, send };
  }

  const taken: [number, unknown] = [202, { mode: "answer", message_id: "m-1" }];
  const refused = (question_asked_at: string | null, message = "Not sent: the run is not waiting on that question. Read the run again."): [number, unknown] => [412, { error: { code: "precondition_failed", message, details: { reason: "question_not_pending", question_asked_at } } }];
  const invalid = (...fields: string[]): [number, unknown] => [422, { error: { code: "input_invalid", message: "The request is not valid.", fields: fields.map((field) => ({ field, reason: "not_allowed", message: "No." })) } }];

  it("names the question shown when the words were begun, and says they were passed on where it says Sent", async () => {
    const { posted, send } = server([202, { mode: "follow_up", message_id: "m-1", passed_on: true }]);
    const at = open(send);
    at.show("q-1");
    at.type("eu");
    at.show("q-2");
    at.type("eu, please");
    await at.submit();
    expect(posted).toEqual([{ key: "k-1", body: { content: "eu, please", question_asked_at: "q-1", if_answered: "pass_on" } }]);
    expect(at.words()).toBe("");
    expect(at.said()).toBe("Somebody answered first. Your words were passed on.");
  });

  it("keeps the words when the run asks something new, and sends them to that question only when sent again", async () => {
    const { posted, send } = server(refused("q-2"), taken);
    const at = open(send);
    at.show("q-1");
    at.type("eu");
    at.show("q-2");
    await at.submit();
    expect(at.words()).toBe("eu");
    expect(at.said()).toBe("Not sent: the run asks something new. Read it, then send again.");
    await at.submit();
    expect(posted[1]!.body).toEqual({ content: "eu", question_asked_at: "q-2", if_answered: "pass_on" });
    expect(at.words()).toBe("");
  });

  it("keeps the words and says the server's message on a 412 with no other question", async () => {
    const { send } = server(refused(null, "Not sent: the run waits on your approval."));
    const at = open(send);
    at.show("q-1");
    at.type("eu");
    await at.submit();
    expect(at.words()).toBe("eu");
    expect(at.said()).toBe("Not sent: the run waits on your approval.");
  });

  it("sends once more to a server that knows no if_answered, still naming the question", async () => {
    const { posted, send } = server(invalid("if_answered"), taken);
    const at = open(send);
    at.show("q-1");
    at.type("eu");
    await at.submit();
    expect(posted).toEqual([
      { key: "k-1", body: { content: "eu", question_asked_at: "q-1", if_answered: "pass_on" } },
      { key: "k-1-2", body: { content: "eu", question_asked_at: "q-1" } },
    ]);
    expect(at.words()).toBe("");
  });

  it("retries no other refusal", async () => {
    for (const answer of [invalid("content"), invalid("if_answered", "question_asked_at"), invalid(), [409, { error: { code: "not_continuable", message: "No." } }] as [number, unknown]]) {
      const { posted, send } = server(answer);
      const at = open(send);
      at.show("q-1");
      at.type("eu");
      await at.submit();
      expect(posted).toHaveLength(1);
      expect(at.words()).toBe("eu");
      act(() => root!.unmount());
    }
  });

  it("names no question for words begun while none was shown", async () => {
    const { posted, send } = server(taken);
    const at = open(send);
    at.show();
    at.type("also check the logs");
    await at.submit();
    expect(posted).toEqual([{ key: "k-1", body: { content: "also check the logs" } }]);
  });
});
