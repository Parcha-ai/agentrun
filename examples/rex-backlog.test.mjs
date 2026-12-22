import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { check, land, prompt } from "./rex-backlog/backlog.mjs";

const at = new URL("./rex-backlog/", import.meta.url);
const tickets = JSON.parse(readFileSync(new URL("tickets.json", at), "utf8"));
const shopCopy = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rex-backlog-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(new URL("shop", at), join(dir, "shop"), { recursive: true });
  return join(dir, "shop");
};

test("every ticket is a real bug: its check fails, for the reason it states", (t) => {
  const shop = shopCopy(t);
  assert.equal(tickets.length, 8);
  for (const { file } of tickets) {
    const { ok, line } = check(shop, file);
    assert.equal(ok, false, file);
    assert.doesNotMatch(line, /did not finish|ERR_|SyntaxError/, `${file}: ${line}`);
  }
});

test("a right fix lands and its check passes", (t) => {
  const shop = shopCopy(t);
  const fix = 'export const slug = (name) => name.normalize("NFD").replace(/[\\u0300-\\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");\n';
  assert.deepEqual(land(shop, "slug", fix), { ok: true, line: "check passes" });
  assert.equal(readFileSync(join(shop, "src/slug.mjs"), "utf8"), fix);
});

test("a wrong fix does not land, and the shop keeps what it had", (t) => {
  const shop = shopCopy(t), before = readFileSync(join(shop, "src/slug.mjs"), "utf8");
  const result = land(shop, "slug", 'export const slug = () => "x";\n');
  assert.equal(result.ok, false);
  assert.match(result.line, /one dash between words/);
  assert.equal(readFileSync(join(shop, "src/slug.mjs"), "utf8"), before);
});

test("a fix cannot write files or start programs while it is checked", (t) => {
  const shop = shopCopy(t);
  assert.equal(land(shop, "slug", 'import { writeFileSync } from "node:fs"; writeFileSync(new URL("../owned", import.meta.url), "x"); export const slug = () => "x";').ok, false);
  assert.throws(() => readFileSync(join(shop, "owned")));
  assert.equal(land(shop, "slug", 'import { execSync } from "node:child_process"; execSync("true"); export const slug = () => "x";').ok, false);
});

test("a ticket's prompt names its file, its check and its question", () => {
  const ask = tickets.find((t) => t.ask);
  assert.match(prompt(ask), /inputs\/shop\/src\/plans\.mjs/);
  assert.match(prompt(ask), /ask_person/);
});
