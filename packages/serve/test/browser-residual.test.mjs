import assert from "node:assert/strict";
import { test } from "node:test";
import { browserResiduals, residualLines, residualWords } from "../dist/browser-residual.js";

const price = { usdPerHour: 0.36, minimumS: 0 };
function read({ rate = price, seconds = 2, end = 5000, session = {} } = {}) {
  const entries = [{ kind: "agentrun.browser_session_open", data: { tag: "a", opened_at: 0, meter_started_at: 0, price: rate } }];
  const sessions = [{ tag: "a", provider: "sample", charged_seconds: seconds, ended_at: new Date(2000).toISOString(), ...session }];
  return browserResiduals(entries, sessions, new Map([["a", end ?? undefined]]));
}

test("only time beyond the recorded charges is due, even after a repeated read", () => {
  const before = read();
  assert.deepEqual(before.parts.map(p => [p.quantity, p.usd]), [[3, 0.0003]]);
  assert.equal(before.usd, 0.0003);
  assert.deepEqual(read(), before);
  assert.equal(read({ seconds: 4 }).usd, 0.0001);
  for (const seconds of [5, 6]) assert.deepEqual(read({ seconds }), { parts: [], usd: 0 });
});

test("a missing close stays open and an unknown price leaves the duration unpriced", () => {
  assert.deepEqual(read({ end: null }).parts.map(p => [p.quantity, p.usd]), [[null, null]]);
  assert.equal(read({ end: null }).usd, null);
  for (const rate of [null, { ...price, usdPerHour: null }, { ...price, minimumS: NaN }]) {
    assert.equal(read({ rate }).usd, null);
  }
  assert.equal(read({ rate: { ...price, usdPerHour: null } }).parts[0].quantity, 3);
  assert.equal(read({ rate: { ...price, usdPerHour: 0 } }).usd, 0);
  assert.equal(read({ end: -1 }).usd, null);
});

test("the provider start and minimum apply once and a provider reporting no session owes nothing", () => {
  assert.equal(read({ session: { started_at: new Date(1000).toISOString() } }).usd, 0.0002);
  assert.equal(read({ rate: { ...price, minimumS: 10 } }).usd, 0.0008);
  assert.equal(read({ session: { provider_record_status: "no_session" } }).usd, 0);
  assert.equal(read({ session: { tag: "other" } }).usd, 0);
});

test("a different session on the same provider cannot cover the missing time", () => {
  const entries = ["a", "b"].map(tag => ({ kind: "agentrun.browser_session_open", data: { tag, opened_at: 0, meter_started_at: 0, price } }));
  const sessions = [{ tag: "a", charged_seconds: 8 }, { tag: "b", charged_seconds: 2 }].map(s => Object.freeze({ ...s, provider: "sample" }));
  const ends = new Map([["a", 5000], ["b", 5000]]);
  assert.equal(browserResiduals(entries, sessions, ends).usd, 0.0003);
  ends.set("a", undefined);
  assert.equal(browserResiduals(entries, sessions, ends).usd, null);
});

test("an unpriced residual keeps the known portion open on every read", () => {
  const known = { usd: 0.0002 };
  assert.deepEqual(residualWords(known, read().parts), { usd: 0.0005 });
  const unknown = residualWords(known, read({ end: null }).parts);
  assert.deepEqual(unknown, { usd: null, so_far_usd: 0.0002, unpriced: 1 });
  assert.deepEqual(residualWords(unknown, [{ usd: 0.0003 }]), { ...unknown, so_far_usd: 0.0005 });
});

test("the remainder joins only the matching billable line and never mutates the input", () => {
  const line = Object.freeze({ meter: "browser_time", provider: "sample", attempt: 1, quantity: 2, usd: 0.0002, billable: true });
  const original = [{ ...line, billable: false }, { ...line, attempt: 2 }, line];
  const { parts } = read({ session: { attempt: 1 } });
  const adjusted = residualLines(original, parts);
  assert.equal(original[2], line);
  assert.deepEqual(adjusted.slice(0, 2), original.slice(0, 2));
  assert.deepEqual([adjusted[2].quantity, adjusted[2].usd], [5, 0.0005]);
  assert.deepEqual(residualLines(original, parts), adjusted);
  assert.equal(residualLines([], read({ end: null }).parts)[0].usd, null);
});

const bounded = { usd: 10, so_far_usd: 2, unpriced: 1, upper_bound: true };
test("an unknown remainder never turns a bound into known spend", () => {
  assert.deepEqual(residualWords(bounded, [{ usd: null }]), { usd: null, so_far_usd: 2, unpriced: 2 });
  const line = { meter: "browser_time", provider: "sample", attempt: 1, billable: true, quantity: 2, ...bounded };
  const [adjusted] = residualLines([line], read({ end: null, session: { attempt: 1 } }).parts);
  assert.equal(adjusted.upper_bound, undefined);
  assert.equal(adjusted.so_far_usd, 2);
});

test("a priced remainder adds to both known spend and its bound", () => {
  assert.deepEqual(residualWords(bounded, [{ usd: 3 }]), { ...bounded, usd: 13, so_far_usd: 5 });
  assert.deepEqual(residualWords({ usd: 10, upper_bound: true }, [{ usd: 3 }]), { ...bounded, usd: 13, so_far_usd: 3 });
  const unknown = { usd: null, unpriced: 1, so_far_usd: 2 };
  assert.deepEqual(residualWords(unknown, [{ usd: 3 }]), { ...unknown, so_far_usd: 5 });
  assert.deepEqual(residualWords(unknown, [{ usd: null }]), { ...unknown, unpriced: 2 });
});

for (const tags of [["priced", "pending"], ["pending", "priced"], ["pending", "priced", "other"]]) {
  test("the total retains known spend for " + tags.join(", "), () => {
    const entries = tags.map(tag => ({ kind: "agentrun.browser_session_open", data: { tag, opened_at: 0, meter_started_at: 0, price } }));
    const sessions = tags.map(tag => ({ tag, provider: "sample", attempt: 1, charged_seconds: 2 }));
    const ends = new Map(tags.map(tag => [tag, tag === "priced" ? 5000 : undefined]));
    const extra = browserResiduals(entries, sessions, ends);
    assert.deepEqual([extra.usd, extra.so_far_usd, extra.unpriced], [null, 0.0003, tags.length - 1]);
    const total = residualWords({ usd: 0.0002 }, extra.parts);
    assert.deepEqual(total, { usd: null, so_far_usd: 0.0005, unpriced: tags.length - 1 });
    const [line] = residualLines([], extra.parts);
    assert.deepEqual([line.usd, line.so_far_usd, line.unpriced], [null, 0.0003, tags.length - 1]);
  });
}

test("a missing session record uses the meter start before the opening commit", () => {
  const session = { tag: "a", started_at: null, charged_seconds: 2 };
  const opening = { tag: "a", opened_at: 1000, price };
  const readAt = (data, row = session) => browserResiduals([{ kind: "agentrun.browser_session_open", data }], [row], new Map([["a", 3000]]));
  const extra = readAt({ ...opening, meter_started_at: 0 });
  assert.deepEqual(extra.parts.map(p => [p.quantity, p.usd]), [[1, 0.0001]]);
  assert.equal(extra.usd, 0.0001);
  assert.equal(readAt(opening, { ...session, started_at: new Date(0).toISOString() }).usd, 0.0001);
  assert.deepEqual(readAt(opening).parts.map(p => [p.quantity, p.usd]), [[null, null]]);
  assert.equal(readAt(opening).usd, null);
});

test("a browser line keeps the basis of any price, including a zero price", () => {
  const session = { provider: "sample", attempt: 1 };
  const join = (...prices) => residualLines([], prices.map(usd => ({ session, usd, quantity: 1 })))[0];
  for (const prices of [[null, 2], [2, null], [null, 0], [0, null]]) {
    const line = join(...prices);
    assert.deepEqual([line.basis, line.usd, line.so_far_usd, line.unpriced], ["estimate", null, prices[0] ?? prices[1], 1]);
  }
  assert.equal(join(null, null).basis, "unpriced");
});
