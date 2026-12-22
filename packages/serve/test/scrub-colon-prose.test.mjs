// `password: <value>` (a colon, the value unquoted) with prose after it on the same line, as a person types it in chat:
// the value is cut, as it is at its line's end, after `=` or quoted. The colon's bare value is read there only under a
// name the rules already call a secret's, and only when it has a value's shape (8 characters or more, a digit or a
// symbol in it, no code name; or letters alone, a capital first and a hump in them, that one sentence mark ends or
// that a password's name labels) and ends at a blank or at sentence punctuation. Prose that names a password (`password: required for login`, `password:
// required! Please`) and code (`{password: x}`) stay uncut. Every value is synthetic, made fresh.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { scrub } from "../dist/secret-cut.js";

const fresh = (hex = randomBytes(6).toString("hex")) => `pw${hex}0Zq`;

test("the synthetic prose value has a digit or symbol even when its random body has letters alone", () => {
  assert.match(fresh("abcdefabcdef"), /[^A-Za-z]/);
});

const CUT = [
  ["at its line's end", (v) => `password: ${v}`],
  ["after = then prose", (v) => `password=${v} Hold on, then echo`],
  ["quoted, then prose", (v) => `password: "${v}" Hold on`],
  ["then a sentence", (v) => `password: ${v} Hold on, then echo.`],
  ["then ; and more", (v) => `password: ${v} ; next step`],
  ["then a period", (v) => `password: ${v}. Then log in`],
  ["then a comma", (v) => `token: ${v}, then the next one`],
  ["in a sentence, capitalized", (v) => `My Password: ${v} for the staging box`],
  ["an api_key, then a question", (v) => `api_key: ${v}? is that right`],
  ["after other words on the line", (v) => `user alice ; password: ${v} ; and then`],
];
for (const [name, make] of CUT) {
  test(`a colon's bare value under a secret's name, ${name}: cut, and nothing else of the line`, async () => {
    const value = fresh();
    const text = make(value);
    const r = await scrub(text, { mode: "cut" });
    assert.equal(r.ok, true);
    assert.ok(!r.text.includes(value), `kept in clear: ${make("<v>")} -> ${JSON.stringify(r.counts)}`);
    // The cut is the value alone: the words around it, and the punctuation that ends the sentence, stay.
    const [head, tail] = text.split(value);
    assert.ok(r.text.startsWith(head) && r.text.endsWith(tail), JSON.stringify(r.text));
    assert.match(r.text.slice(head.length, r.text.length - tail.length), /^\[redacted:[a-z0-9-]+\]$/);
  });
}

// A value of letters alone, a capital first and a hump in it (a lower-case letter right before a capital, `CopperLumen`),
// that one sentence mark ends (`!`, `?`, `.` or `,`): the word before the mark is the colon's value, cut, and the mark
// stays. A word with no hump (`required!`, `Expired.`, `FORGOTTEN?`) is prose's, and a variable's name (`apiToken.`)
// code's: kept (below).
const humped = () => {
  const word = () => [...randomBytes(6)].map((b, i) => String.fromCharCode((i === 0 ? 65 : 97) + (b % 26))).join("");
  return `${word()}${word()}`;
};
const ONE_MARK = [
  ["then !", (v) => `password: ${v}! then log in`],
  ["then ?", (v) => `password: ${v}? then log in`],
  ["then .", (v) => `password: ${v}. Then log in`],
  ["then ,", (v) => `token: ${v}, then the next one`],
];
for (const [name, make] of ONE_MARK) {
  test(`a colon's value of letters alone, a hump in it, ${name}: the value is cut, the mark and the prose stay`, async () => {
    const value = humped();
    const text = make(value);
    const r = await scrub(text, { mode: "cut" });
    assert.ok(!r.text.includes(value), `kept in clear: ${make("<v>")} -> ${JSON.stringify(r.text)}`);
    const [head, tail] = text.split(value);
    assert.ok(r.text.startsWith(head) && r.text.endsWith(tail), JSON.stringify(r.text));
    assert.match(r.text.slice(head.length, r.text.length - tail.length), /^\[redacted:[a-z0-9-]+\]$/);
  });
}
test("the review's case, `password: CopperLumen! then log in`: CopperLumen is cut, its `!` stays", async () => {
  const r = await scrub("password: CopperLumen! then log in", { mode: "cut" });
  assert.match(r.text, /^password: \[redacted:[a-z0-9-]+\]! then log in$/, r.text);
});

// Under a password's name the same letters are cut with no mark after them too: a password typed in a sentence. Random
// ones, and pinned ones with no digit, which a random hex body rarely gives (about one in 2,560).
const PASSWORD_LABELS = ["password", "Password", "My password", "db_password", "dbPassword", "passwd", "passphrase", "DB_PASS", "DB_PASS_2", "DB_PWD", "MYSQL_PWD", "PGPASSWORD"];
const HUMPED = ["CoppercccebacbLumen", "CopperfecbfbbeLumen", "CorrectHorseBattery", "CopperLumen"];
for (const label of PASSWORD_LABELS) {
  test(`letters alone with a hump under ${label}, prose right after them: cut, and nothing else of the line`, async () => {
    for (const value of [humped(), ...HUMPED]) {
      const r = await scrub(`use ${label}: ${value} then log in`, { mode: "cut" });
      assert.match(r.text, new RegExp(`^use ${label}: \\[redacted:[a-z0-9-]+\\] then log in$`), `${value} -> ${r.text}`);
    }
  });
}
test("the accepted cost: a product's name in a password's slot reads as a password does, and is cut", async () => {
  const r = await scrub("password: JavaScript apps need one", { mode: "cut" });
  assert.match(r.text, /^password: \[redacted:[a-z0-9-]+\] apps need one$/, r.text);
});

const KEPT = [
  ["prose naming a password", "password: required for login, then the next field"],
  ["prose, a long word with no digit or symbol", "Password: mandatory before anything else happens"],
  ["code: a flow map", "const body = {password: x, user: y}"],
  ["code: a flow map, a value-shaped value", `call({password: ${"pw1234abcd"}, user: y})`],
  ["code: a member chain", "token: cfg.apiToken then refresh"],
  ["code: a snake_case name", "secret: client_secret_value is read below"],
  ["a short value", "password: pw12 then go"],
  ["words a hyphen joins", "Text shaped like a secret: well-known key prefixes such as these"],
  ["words a slash joins", "token: read/write access is what it grants"],
  ["a name no rule calls a secret", `username: ${"user1234abcd"} for the staging box`],
  ["code: a type annotation, then its default", "token: Optional[str] = None"],
  ["code: an annotation, then more of it", `secret: ${"Dict[str,int]"} : ignored`],
  ["a word then !, no hump", "password: required! Please try again"],
  ["a word then ?, no hump", "token: forgotten? then reset it"],
  ["a word then ., no hump", "password: expired. Please reset it"],
  ["a capitalized word then !", "Password: Required! Please try again"],
  ["a word in capitals then ?", "token: FORGOTTEN? then reset it"],
  ["a word then ,, no hump", "Password: mandatory, then the next field"],
  ["code: a variable's name in prose, then .", "token: apiToken. Then refresh it"],
  ["a product's name in prose, no mark after it", "api_key: OpenRouter gives you one on its site"],
  ["a product's name under a token's name, no mark after it", "token: GitHub makes one for each job"],
  ["a product's name under a secret's name, no mark after it", "client_secret: OpenRouter shows it once"],
  ["a password's name, words in lower case", "password: coppercccebacblumen then log in"],
  ["a password's name, words a hyphen joins", "password: Copper-Lumen-Harbor then log in"],
  ["a password's name, a capitalized word", "password: Required before you go on"],
  ["a password's name, a word in capitals", "password: FORGOTTEN then reset it"],
  ["code: a variable's name under a password's name", "password: userPassword then the next field"],
  ["code: a type under a password's name", "password: SecretStr then the next field"],
  ["code: a type's union under a password's name", "password: LoginSecret | None"],
  ["code: a flow map under a password's name", "const body = {password: LoginSecret then}"],
];
for (const [name, text] of KEPT) {
  test(`${name}: kept whole (${JSON.stringify(text)})`, async () => {
    const r = await scrub(text, { mode: "count" });
    assert.deepEqual(r.cuts, [], `${text} -> ${JSON.stringify(r.counts)}`);
  });
}
