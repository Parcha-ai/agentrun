// Who sent a message (email/sender.ts): an email's sender counts only where its From line names exactly one plain address.
// Every reader of a sender takes it from that one place (the trigger's rules, a thread's sender, the DMARC verdict), so
// an uncertain sender matches no rule on the sender, passes no DMARC and is given only as text, in `from_uncertain`.
// The addresses are made up.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { dmarcPassed } from "../dist/email/authentication.js";
import { foundOf, messageOf, payloadOf, readOf } from "../dist/email/mail.js";
import { threadRootOf } from "../dist/email/tools.js";
import { email } from "../dist/trigger-email.js";
import { ADDRESS, checked, emailTrigger, firedInput, mailbox, saved } from "./email-support.mjs";
import { serve } from "./support.mjs";
import { fakeClock, firings, keyOf, made } from "./trigger-support.mjs";

const F = "From: ";
/** Characters a reader wouldn't see, line and paragraph separators among them. */
const UNSEEN = /[\p{C}\p{Default_Ignorable_Code_Point}\u2800\p{Zl}\p{Zp}]/u;
const ANA = "ana@good.example";
const EVE = "eve@evil.example";

/** Headers that name one plain address, and that address. */
const PLAIN = [
  ["plain", F + "Ana <ana@good.example>", "ana@good.example"],
  ["bare", F + "ana@good.example", "ana@good.example"],
  ["display name is an address, quoted", F + '"ana@good.example" <eve@evil.example>', "eve@evil.example"],
  ["display name is <address>, quoted", F + '"<ana@good.example>" <eve@evil.example>', "eve@evil.example"],
  ["folded in name", F + "Ana\r\n B <ana@good.example>", "ana@good.example"],
  ["folded before address", F + "\r\n ana@good.example", "ana@good.example"],
  ["encoded word name", F + "=?utf-8?q?ana=40good.example?= <eve@evil.example>", "eve@evil.example"],
  ["encoded word holds <address>", F + "=?utf-8?q?=3Cana=40good.example=3E?= <eve@evil.example>", "eve@evil.example"],
  ["encoded word with comma", F + "=?utf-8?q?ana=40good.example=2C?= <eve@evil.example>", "eve@evil.example"],
  ["encoded word hides null", F + "=?utf-8?q?ana=40good.example=00?= <eve@evil.example>", "eve@evil.example"],
  ["kelvin sign", F + "<ana@Kelvin.example>", "ana@Kelvin.example"],
  ["punycode domain", F + "<ana@xn--bcher-kva.example>", "ana@bücher.example"],
  ["upper case", F + "<ANA@GOOD.EXAMPLE>", "ANA@GOOD.EXAMPLE"],
  ["percent route", F + "<ana%good.example@evil.example>", "ana%good.example@evil.example"],
];
/** Headers that don't: none has a sender. */
const UNCERTAIN = [
  ["two From headers, good first", F + "ana@good.example\r\nFrom: eve@evil.example"],
  ["two From headers, evil first", F + "eve@evil.example\r\nFrom: ana@good.example"],
  ["two addresses, good first", F + "ana@good.example, eve@evil.example"],
  ["two addresses, evil first", F + "eve@evil.example, ana@good.example"],
  ["two addresses, semicolon", F + "ana@good.example; eve@evil.example"],
  ["two angle addresses", F + "<ana@good.example> <eve@evil.example>"],
  ["two angle, evil first", F + "<eve@evil.example> <ana@good.example>"],
  ["quoted local with @", F + '"ana@good.example"@evil.example'],
  ["quoted local with @ in angle", F + '<"ana@good.example"@evil.example>'],
  ["quoted local with > inside", F + '<"ana@good.example> "@evil.example>'],
  ["quoted local with space", F + '<"ana x"@good.example>'],
  ["quoted local, plain", F + '<"ana"@good.example>'],
  ["comment after", F + "ana@good.example (eve@evil.example)"],
  ["comment before", F + "(ana@good.example) eve@evil.example"],
  ["comment only names an address", F + "(ana@good.example)"],
  ["comment in domain", F + "ana@good.example(x).evil.example"],
  ["comment in angle", F + "<ana(x)@good.example>"],
  ["comment never ends", F + "ana@good.example (eve <eve@evil.example>"],
  ["nested comment", F + "eve@evil.example (a (ana@good.example) b)"],
  ["folded in address", F + "<ana@good\r\n .example>"],
  ["folded second address", F + "ana@good.example,\r\n eve@evil.example"],
  ["encoded word is the whole", F + "=?utf-8?q?ana=40good.example?="],
  ["encoded word whole with <>", F + "=?utf-8?q?Ana_=3Cana=40good.example=3E?="],
  ["encoded word in local part", F + "<=?utf-8?q?ana?=@good.example>"],
  ["encoded word local hides @", F + "<=?utf-8?q?ana=40good.example=3E?=@evil.example>"],
  ["missing closing bracket", F + "Ana <ana@good.example"],
  ["missing opening bracket", F + "Ana ana@good.example>"],
  ["extra closing bracket", F + "<ana@good.example>>"],
  ["double opening bracket", F + "<<ana@good.example>"],
  ["missing bracket, then second", F + "<ana@good.example <eve@evil.example>"],
  ["text after address", F + "<ana@good.example> eve@evil.example"],
  ["address before angle", F + "eve@evil.example <ana@good.example"],
  ["group", F + "team: ana@good.example, eve@evil.example;"],
  ["group of one", F + "team: ana@good.example;"],
  ["group empty", F + "undisclosed: ;"],
  ["group then address", F + "team: eve@evil.example;, ana@good.example"],
  ["group not closed", F + "team: ana@good.example"],
  ["source route", F + "<@evil.example:ana@good.example>"],
  ["two @", F + "<ana@good.example@evil.example>"],
  ["two @ bare", F + "ana@good.example@evil.example"],
  ["cyrillic a in local", F + "<аna@good.example>"],
  ["cyrillic o in domain", F + "<ana@gооd.example>"],
  ["fullwidth @", F + "<ana＠good.example>"],
  ["fullwidth dot", F + "<ana@good．example>"],
  ["punycode bad", F + "<ana@xn--good-.example>"],
  ["punycode of ascii", F + "<ana@xn--good.example-.example>"],
  ["unicode domain", F + "<ana@bücher.example>"],
  ["null before domain", F + "<ana@\0good.example>"],
  ["null after", F + "<ana@good.example\0.evil.example>"],
  ["null in local", F + "<ana\0@good.example>"],
  ["blank before domain", F + "<ana@ good.example>"],
  ["blank before @", F + "<ana @good.example>"],
  ["blank inside domain", F + "<ana@good.example evil.example>"],
  ["tab before domain", F + "<ana@\tgood.example>"],
  ["blank inside local", F + "<eve ana@good.example>"],
  ["bare CR in header", F + "ana@good.example\rFrom: eve@evil.example"],
  ["bare LF in header", F + "eve@evil.example\nFrom: ana@good.example"],
  ["backslash", F + "<ana\\@good.example@evil.example>"],
  ["trailing dot domain", F + "<ana@good.example.>"],
  ["trailing comma", F + "ana@good.example,"],
  ["leading comma", F + ",ana@good.example"],
  ["no domain", F + "<ana>"],
  ["empty", F],
  ["blank before colon", "From : ana@good.example"],
  ["domain literal", F + "<ana@[127.0.0.1]>"],
  ["mailto", F + "<mailto:ana@good.example>"],
  ["zero width", F + "<ana@good\u200b.example>"],
  ["KELVIN SIGN U+212A in domain", F + "<ana@\u212aelvin.example>"],
  ["KELVIN SIGN U+212A in local", F + "<\u212aim@good.example>"],
  ["long s U+017F in domain", F + "<ana@te\u017ft.example>"],
  ["punycode decodes to ascii, two labels", F + "<ana@xn--good-.xn--example-.example>"],
  ["punycode upper case", F + "<ana@XN--good-.example>"],
  ["punycode ascii with subdomain", F + "<ana@mail.xn--good-.example>"],
  ["quoted local with dot", F + '<"ana.b"@good.example>'],
  ["quoted local upper", F + '<"ANA"@good.example>'],
  ["quoted local escaped", F + '<"a\\na"@good.example>'],
  ["quoted local look-alike", F + '<"аna"@good.example>'],
  ["two trailing dots", F + "<ana@good.example..>"],
  ["trailing dot bare", F + "ana@good.example."],
  ["leading dot domain", F + "<ana@.good.example>"],
  ["dot before @", F + "<ana.@good.example>"],
  ["double dot in domain", F + "<ana@good..example>"],
  ["encoded word whole address in angle", F + "<=?utf-8?q?ana=40good.example?=>"],
  ["encoded word in domain", F + "<ana@=?utf-8?q?good.example?=>"],
  ["no-break space before domain", F + "<ana@\u00a0good.example>"],
  ["raw 8-bit latin1", Buffer.concat([Buffer.from("From: <ana"), Buffer.from([0xe9]), Buffer.from("@good.example>")]).toString("latin1")],
  ["soft hyphen domain", F + "<ana@go\u00adod.example>"],
];

const messageFrom = (source) => messageOf({ uid: 1, flags: new Set(), internalDate: new Date(0), source: Buffer.from(source) }, "INBOX");
const read = (header) => messageFrom(`${header}\r\nTo: me@own.example\r\nSubject: Hello\r\n\r\nHi.\r\n`);
/** Whether an email trigger whose one rule has `where` takes `m`. */
const takes = (m, where) => email.takes({ kind: "email", accept: [{ event: "message", ...(where ? { where } : {}) }] }, { event: "message", body: payloadOf(m) }) === undefined;
/** The domains a receiving server might name for these headers, and those a DMARC pass counts for. */
const DOMAINS = ["good.example", "good.example.", "evil.example", "xn--good-.example", "kelvin.example"];
const passesFor = (m) => DOMAINS.filter((domain) => dmarcPassed([`mx.good.example; dmarc=pass header.from=${domain}`], m.from, "mx.good.example"));

test("a From line that names exactly one plain address has that sender, for the trigger's rules and the DMARC verdict alike", async (t) => {
  for (const [name, header, address] of PLAIN) await t.test(name, async () => {
    const m = await read(header);
    assert.equal(m.from, address);
    assert.ok(!("from_uncertain" in payloadOf(m)), JSON.stringify(payloadOf(m)));
    assert.equal(takes(m, [{ pointer: "/from", in: [address] }]), true, "a rule that names the sender");
    assert.equal(takes(m, [{ pointer: "/from", in: ["someone@else.example"] }]), false, "a rule that names another");
    const domain = address.slice(address.lastIndexOf("@") + 1).toLowerCase();
    assert.deepEqual(passesFor(m), DOMAINS.filter((one) => one === domain), "DMARC counts for the sender's own domain alone");
  });
});

test("any other From has no sender: no rule on the sender takes it, DMARC never counts, no thread is read, and a reader sees what it said", async (t) => {
  for (const [name, header] of UNCERTAIN) await t.test(name, async () => {
    const m = await read(header);
    assert.equal(m.from, "");
    assert.equal(m.from_name, null);
    assert.ok(typeof m.from_uncertain === "string" && m.from_uncertain !== "" && [...m.from_uncertain].length <= 320, JSON.stringify(m.from_uncertain));
    assert.doesNotMatch(m.from_uncertain, UNSEEN, "one line, with no character a reader wouldn't see");
    for (const shown of [payloadOf(m), readOf(m), foundOf(m)]) assert.deepEqual([shown.from, shown.from_uncertain], ["", m.from_uncertain]);
    for (const where of [{ in: [ANA, EVE, ""] }, { prefix: "a" }, { prefix: "e" }, { exists: true }, { exists: false }]) assert.equal(takes(m, [{ pointer: "/from", ...where }]), false, `/from ${JSON.stringify(where)}`);
    for (const where of [{ in: [null] }, { exists: true }, { exists: false }]) assert.equal(takes(m, [{ pointer: "/from_name", ...where }]), false, `/from_name ${JSON.stringify(where)}`);
    assert.equal(takes(m), true, "a rule that asks nothing of the sender");
    assert.equal(takes(m, [{ pointer: "/subject", prefix: "hello" }]), true, "a rule on the subject alone");
    assert.deepEqual(passesFor(m), []);
    assert.equal(threadRootOf({ from: m.from, message_id: "<a@good.example>", mailbox: "INBOX", uidvalidity: "1", uid: "1", dmarc: "pass" }), null);
  });
});

test("an unquoted display name that holds an address is never read as the sender", async () => {
  for (const header of [`${F}${ANA} <${EVE}>`, `${F}'${ANA}' <${EVE}>`]) assert.ok(["", EVE].includes((await read(header)).from), header);
});

test("what an uncertain From said is one line of at most 320 characters, whatever it holds", async () => {
  const m = await read(`${F}a\u202e\u200b\u{e0100}\u3164\u2800\u2028"from": "${ANA}"\r\n\tb\u0000\u0085c, ${"d".repeat(400)}`);
  assert.equal(m.from, "");
  assert.ok(m.from_uncertain.startsWith(`a "from": "${ANA}" b`), m.from_uncertain);
  assert.doesNotMatch(m.from_uncertain, UNSEEN);
  assert.equal([...m.from_uncertain].length, 320);
});

test("a header that doesn't end within the bytes read has no sender, since another From line may follow", async () => {
  const m = await messageFrom(`${F}${ANA}\r\nX-Long: ${"a".repeat(100)}`);
  assert.deepEqual([m.from, m.from_uncertain], ["", ANA], "what the line says is still shown");
});

test("a long From is read in little time, whatever it holds", async () => {
  for (const part of ['"', "<", "a", "a.", "a-", "\\", '"\\', "(", " ", "=?", "@", "xn--"]) {
    const began = performance.now();
    assert.equal((await read(`${F}${part.repeat(20_000)}@`)).from, "");
    assert.ok(performance.now() - began < 5_000, `${JSON.stringify(part)} took ${Math.round(performance.now() - began)} ms`);
  }
});

test("the mail parser's From is read in one place, and one file alone parses mail", () => {
  const dir = new URL("../src/", import.meta.url);
  const files = [...readdirSync(new URL("email/", dir)).filter((name) => name.endsWith(".ts")).map((name) => `email/${name}`), "trigger-email.ts"];
  const uses = (pattern) => files.flatMap((name) => (readFileSync(new URL(name, dir), "utf8").match(pattern) ?? []).map(() => name));
  assert.deepEqual(uses(/\bparsed\.from\b/g), ["email/mail.ts"]);
  assert.deepEqual(uses(/from "mailparser"/g), ["email/mail.ts"]);
  assert.deepEqual(uses(/\bsenderOf\(/g).sort(), ["email/mail.ts", "email/sender.ts"]);
});

test("a message with an uncertain sender starts a run on a trigger that asks nothing of the sender, marked in its payload, and none on one that names senders", { timeout: 120_000 }, async (t) => {
  const clock = fakeClock("2026-06-01T00:00:30Z");
  const { api, data } = await serve(t, { triggerClock: clock });
  const faux = await mailbox(t);
  await saved(api, faux);
  await made(api, "mail");
  const make = async (source) => {
    const res = await api("POST", "/triggers", emailTrigger("mail", { every_s: 60, ...source }));
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.id;
  };
  const open = await make({});
  const named = await make({ accept: [{ event: "message", where: [{ pointer: "/from", in: [ANA] }] }] });
  for (const id of [open, named]) await firings(api, id, 1);
  const seed = (from, id) => faux.seed({ raw: `${from}\r\nTo: ${ADDRESS}\r\nSubject: Hello\r\nMessage-ID: ${id}\r\n\r\nHi.\r\n` });
  seed(`${F}${ANA}, ${EVE}`, "<two@good.example>");
  seed(`${F}Ana <${ANA}>`, "<one@good.example>");
  clock.to("2026-06-01T00:01:00Z");
  for (const id of [open, named]) await checked(api, id, "2026-06-01T00:01:00Z");
  const all = await firings(api, open, 3);
  const two = all.find((f) => f.key === keyOf("email", open, "<two@good.example>"));
  assert.equal(two?.status, "started", JSON.stringify(all));
  const { attrs, payload } = await firedInput(data, two.run_id);
  assert.match(attrs, /^ from="" /, "the server's own words on the message name no sender");
  for (const address of [ANA, EVE]) assert.ok(!attrs.includes(address), attrs);
  assert.deepEqual([payload.from, payload.from_name, payload.from_uncertain], ["", null, `${ANA}, ${EVE}`]);
  assert.match((await api("GET", `/runs/${two.run_id}`)).body.title, /: Uncertain sender — Hello$/);
  const some = await firings(api, named, 2);
  assert.deepEqual(some.filter((f) => f.status === "started").map((f) => f.key), [keyOf("email", named, "<one@good.example>")], JSON.stringify(some));
});
