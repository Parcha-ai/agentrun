// Followers: a wait the projection counted as shown is posted even when reading what the run waits on fails for a while
// (the server busy or restarting); a read that cannot answer says so in the thread, with the run's console link.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentRunLink } from "../dist/index.js";
import { Followers } from "../dist/follower.js";

const busy = () => new Response(JSON.stringify({ error: { code: "busy", message: "Busy." } }), { status: 503, headers: { "content-type": "application/json", "retry-after": "3600" } });
const page = { status: "input_required", reset: true, rows: [{ id: "t1", kind: "text_block", seq: 1, created_at: "2026-12-04T12:00:01.000Z", text: "Which region?", summary: null, tool_name: null, tool_use_id: null, tool_status: null }], drop: [], final: false, has_more: false, next_after: 1 };
const waiting = { id: "run_1", status: "input_required", created_at: "2026-12-04T12:00:00.000Z", updated_at: "2026-12-04T12:00:02.000Z", pending: { kind: "question", question: "Which region?", asked_at: "2026-12-04T12:00:02.000Z" } };

/** Followers over a link whose run reads answer `reads` in turn, its timeline one input_required page; and what the
 *  thread was sent (a stream's chunks joined). */
async function followed(reads, shown = page) {
  let n = 0;
  const fetch = async () => {
    const read = reads[Math.min(n++, reads.length - 1)];
    return typeof read === "function" ? read() : Response.json(read);
  };
  const link = new AgentRunLink({ url: "https://agentrun.example", apiKey: "not-a-secret", triggerId: "trg_1", secret: "whsec_bm90LWEtc2VjcmV0", fetch });
  link.client.runs.follow = async function* () {
    yield shown;
  };
  const posted = [];
  const thread = {
    post: async (message) => {
      if (message?.[Symbol.asyncIterator]) {
        let text = "";
        for await (const chunk of message) if (typeof chunk === "string") text += chunk;
        posted.push(text);
      } else posted.push(message);
    },
    startTyping: async () => undefined,
  };
  const lines = [];
  const followers = new Followers(link, (line) => lines.push(line));
  followers.follow("run_1", thread);
  for (const end = Date.now() + 20_000; Date.now() < end && followers.knows("run_1"); ) await new Promise((resolve) => setTimeout(resolve, 20));
  await followers.close();
  return { posted, lines };
}

test("a question is posted after its run read rides out a busy server", async () => {
  const { posted } = await followed([busy, busy, waiting]);
  assert.ok(posted.some((message) => typeof message === "string" && message.startsWith("*Question:* Which region?")), JSON.stringify(posted));
});

test("a run read that cannot answer says the run waits, with its console link", async () => {
  const { posted, lines } = await followed([() => new Response(JSON.stringify({ error: { code: "not_found", message: "No such run." } }), { status: 404, headers: { "content-type": "application/json" } })]);
  assert.ok(posted.some((message) => typeof message === "string" && /waits on you/.test(message) && message.includes("https://agentrun.example/#/runs/run_1")), JSON.stringify(posted));
  assert.ok(lines.some((line) => /reading what it waits on failed/.test(line)));
});

const unshown = (message, fields) => ({ ...waiting, ...fields, text_not_ready: { retry_after_ms: 5000, message } });

test("what a run waits on that can't be shown yet is said so, with its console link: never an empty question or an empty call", async () => {
  const said = "The run waits on a person. What it waits on can't be shown yet.";
  for (const pending of [
    { kind: "question", question: "", asked_at: "2026-12-04T12:00:02.000Z" },
    { kind: "approval", id: "ap1", tool: "", call_id: "c1", args_preview: "", requested_at: "2026-12-04T12:00:02.000Z" },
  ]) {
    const { posted } = await followed([unshown(said, { pending })]);
    assert.ok(posted.includes(`${said} <https://agentrun.example/#/runs/run_1|Open it in the console>.`), JSON.stringify(posted));
    assert.equal(posted.some((message) => typeof message !== "string" || message.includes("Question:")), false, JSON.stringify(posted));
  }
});

test("an end whose words can't be shown yet is said so, with its console link: never silence, never a failure without its reason", async () => {
  for (const [status, said] of [["completed", "The run finished. Its answer can't be shown yet."], ["failed", "The run failed. Its reason can't be shown yet."]]) {
    const { posted } = await followed([unshown(said, { status, pending: null, result: null })], { ...page, status, rows: [{ ...page.rows[0], kind: "user_prompt" }], final: true });
    assert.deepEqual(posted.filter((message) => message !== ""), [`${said} <https://agentrun.example/#/runs/run_1|Open it in the console>.`]);
  }
});
