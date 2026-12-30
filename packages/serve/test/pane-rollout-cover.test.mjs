// A carried value an agent says over several messages is covered in each line of its CLI's session file before the
// pane's mirror journals it (runner/pane-rollout-cover.ts), so the file a later claim restores holds no piece of it.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

const { mirrorThreads, restoreThreads, ROLLOUT } = await import("../dist/runner/pane-loop.js");
const { HOLD_MS, rolloutCover } = await import("../dist/runner/pane-rollout-cover.js");
const { cutCarriedWrites, heldRedactorOf } = await import("../dist/runner/redact.js");

const VALUE = "zebra-lantern-marble-917";
const PATH = "2026/12/01/thread-1.jsonl";
const line = (record) => `${JSON.stringify(record)}\n`;
const item = (item) => line({ type: "event_msg", payload: { type: "item_completed", item } });
const codex = (text) => item({ type: "Reasoning", summary_text: [text], raw_content: [] }) + item({ type: "AgentMessage", content: [{ type: "Text", text }] }) + line({ type: "event_msg", payload: { type: "agent_message", message: text } }) + line({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] } });
const claude = (text) => line({ type: "assistant", uuid: "u1", message: { role: "assistant", content: [{ type: "text", text }] } });
const user = (text) => line({ type: "user", message: { role: "user", content: text } });
const said = (file) => file.split("\n").filter(Boolean).map((one) => JSON.parse(one)).flatMap(({ payload, message }) =>
  payload?.item?.summary_text ?? payload?.item?.content?.map((block) => block.text) ?? payload?.message ?? payload?.last_agent_message ?? (message ?? payload)?.content?.map?.((block) => block.text) ?? []);

/** A pane's claim over `entries`: its restored file, the mirror over it and the clock its wait is read by. */
async function claimOver(t, entries, values = [VALUE]) {
  const home = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "cover-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const clock = { now: 0 };
  const cover = rolloutCover(() => values, () => clock.now);
  const sizes = await restoreThreads(home, entries, undefined, cover);
  const file = join(home, "sessions", PATH);
  mkdirSync(dirname(file), { recursive: true });
  const redact = heldRedactorOf([], []);
  redact.carry("p1", values);
  const fails = { next: false };
  const put = async (path, text, open) => {
    if (fails.next) {
      fails.next = false;
      throw new Error("not written");
    }
    const written = [{ kind: ROLLOUT, data: { path, text, ...(open ? { open } : {}) } }];
    const carried = redact.carried("p1");
    entries.push(...(carried ? cutCarriedWrites(written, carried) : written));
  };
  return {
    clock,
    fails,
    write: (text) => appendFileSync(file, text),
    mirror: (drain = false, last = drain) => mirrorThreads(home, sizes, put, { cover, drain, last }),
    restored: () => readFileSync(file, "utf8"),
  };
}
const stored = (entries) => entries.map(({ data }) => data.text).join("");

for (const [cli, says] of [["Codex", codex], ["Claude Code", claude]]) {
  test(`${cli}: a value said over three messages, mirrored one by one, is stored in none of them`, async (t) => {
    const entries = [];
    const pane = await claimOver(t, entries);
    for (const part of ["It begins zebra", "-lantern", "-marble-917 and ends."]) {
      pane.write(says(part));
      await pane.mirror();
    }
    await pane.mirror(true);
    const texts = said(stored(entries));
    assert.deepEqual([...new Set(texts)], ["It begins [redacted]", "[redacted]", "[redacted] and ends."]);
    const next = await claimOver(t, entries);
    assert.equal(next.restored(), stored(entries), "the next claim's file is the covered one");
  });

  for (const cut of [5, 12, 20]) {
    test(`${cli}: a value whose first ${cut} letters were said before a restart is covered after it`, async (t) => {
      const entries = [];
      const before = await claimOver(t, entries);
      before.write(says(`It begins ${VALUE.slice(0, cut)}`));
      await before.mirror(true);
      const at = entries.length;
      const after = await claimOver(t, entries);
      after.write(user("go on") + says(`${VALUE.slice(cut)} and ends.`));
      await after.mirror(true);
      assert.deepEqual([...new Set(said(stored(entries.slice(at))).filter((text) => text !== "go on"))].filter((text) => typeof text === "string"), ["[redacted] and ends."]);
      if (cut >= 8) assert.ok(!stored(entries).includes(VALUE.slice(0, 5)));
    });
  }
}

test("ordinary lines are stored byte for byte, in the order they were written", async (t) => {
  const entries = [];
  const pane = await claimOver(t, entries);
  const text = `${user("hi")}{"type":"assistant",  "message": {"role":"assistant","content":[{"type":"text","text":"a zebra"}]}}\n${claude("crossing the road")}not json\n${claude("Done.")}`;
  pane.write(text);
  await pane.mirror();
  assert.equal(stored(entries), text);
  assert.ok(entries.every(({ data }) => data.open === undefined));
});

test("a line that ends in a value's first letters waits for the next text, and no longer than HOLD_MS", async (t) => {
  const entries = [];
  const pane = await claimOver(t, entries);
  pane.write(user("hi") + claude("I saw a ze") + user("more"));
  await pane.mirror();
  assert.equal(stored(entries), user("hi"));
  pane.clock.now = HOLD_MS - 1;
  await pane.mirror();
  assert.equal(stored(entries), user("hi"));
  pane.clock.now = HOLD_MS;
  await pane.mirror();
  assert.equal(stored(entries), pane.restored(), "written as it is, with what follows it");
  // The value comes after all: what is left of it goes.
  pane.write(claude(`${VALUE.slice(2)}.`));
  await pane.mirror();
  assert.equal(said(stored(entries)).at(-1), "[redacted].");
});

test("a run that carries nothing is mirrored as its CLI wrote it", async (t) => {
  const entries = [];
  const pane = await claimOver(t, entries, []);
  pane.write(claude("ends in ze") + claude("bra"));
  await pane.mirror();
  assert.equal(stored(entries), pane.restored());
});

test("the last mirror of a claim leaves no line behind, drained or not", async (t) => {
  const entries = [];
  const pane = await claimOver(t, entries);
  pane.write(claude("I saw a ze"));
  await pane.mirror();
  assert.equal(stored(entries), "");
  await pane.mirror(false, true);
  assert.equal(stored(entries), pane.restored());
});

const thinks = { "Claude Code": (thinking, n) => line({ type: "assistant", uuid: `t${n}`, message: { role: "assistant", content: [{ type: "thinking", thinking, signature: `signed-${n}` }] } }),
  Codex: (text, n) => line({ type: "response_item", payload: { type: "reasoning", id: `r${n}`, summary: [{ type: "summary_text", text }], encrypted_content: `signed-${n}` } }) };
for (const [cli, thought] of Object.entries(thinks)) {
  test(`${cli}: signed thinking a cover changed is not in the file put back, whole value or in pieces, and the rest is`, async (t) => {
    const entries = [];
    const before = await claimOver(t, entries);
    before.write(user("go") + thought(`Whole ${VALUE} here`, 1) + thought("then zebra-lan", 2) + thought("tern-marble-917 too", 3) + thought("plain", 4) + claude("Done."));
    await before.mirror(true);
    assert.ok(stored(entries).includes("signed-1"), "the stored lines keep it, covered");
    const after = await claimOver(t, entries);
    const back = after.restored();
    assert.deepEqual(["signed-1", "signed-2", "signed-3", "signed-4"].filter((one) => back.includes(one)), ["signed-4"]);
    assert.ok(back.startsWith(user("go")) && back.endsWith(thought("plain", 4) + claude("Done.")));
    // What the CLI writes next is read on from where the file put back ends.
    const at = entries.length;
    after.write(claude("And on."));
    await after.mirror(true);
    assert.equal(stored(entries.slice(at)), claude("And on."));
  });
}

test("a piece whose write failed is covered the same when it is written again", async (t) => {
  const entries = [];
  const before = await claimOver(t, entries);
  before.write(claude(`It begins ${VALUE.slice(0, 20)}`));
  await before.mirror(true);
  const after = await claimOver(t, entries);
  after.write(claude(`${VALUE.slice(20)} and ends.`));
  after.fails.next = true;
  await assert.rejects(after.mirror(true), /not written/);
  await after.mirror(true);
  assert.equal(said(stored(entries)).at(-1), "[redacted] and ends.");
});

test("after a restart what is said and what is thought each go on from a value of their own", async (t) => {
  const other = "copper-violin-harbor-335";
  const thinking = (text) => line({ type: "assistant", uuid: "t", message: { role: "assistant", content: [{ type: "thinking", thinking: text }] } });
  for (const values of [[VALUE, other], [other, VALUE]]) {
    const entries = [];
    const before = await claimOver(t, entries, values);
    before.write(claude(`Say ${VALUE.slice(0, 20)}`) + thinking(`Think ${other.slice(0, 20)}`));
    await before.mirror(true);
    const at = entries.length;
    const after = await claimOver(t, entries, values);
    after.write(claude(`${VALUE.slice(20)} said`) + thinking(`${other.slice(20)} thought`));
    await after.mirror(true);
    assert.equal(stored(entries.slice(at)), claude("[redacted] said") + thinking("[redacted] thought"));
  }
});
