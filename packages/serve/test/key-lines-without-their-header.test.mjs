// A text whose beginning was cut (a command's last lines, a file read from its middle) or a key kept without its armor
// (one line in an env file) holds a private key's body with no BEGIN line before it. Its lines are cut all the same: up
// from the END line, or on from the key's own first bytes. Every key is made at runtime, so the source holds no
// key-shaped literal.
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { test } from "node:test";
import { redactedAnswer } from "../dist/key-refusal.js";
import { scanned } from "../dist/redact/match.js";
import { redactSecrets } from "../dist/redact/secrets.js";
import { scrub } from "../dist/secret-cut.js";

const dashes = "-".repeat(5);
const WORDS = ["PRIVATE", "KEY"].join(" ");
const pemOf = (kind, options, format) => generateKeyPairSync(kind, options).privateKey.export({ type: format, format: "pem" }).trim();
const wrapped = (bytes, width) => bytes.toString("base64").match(new RegExp(`.{1,${width}}`, "g"));
const openssh = () => [`${dashes}BEGIN OPENSSH ${WORDS}${dashes}`, ...wrapped(Buffer.concat([Buffer.from("openssh-key-v1\0"), randomBytes(420)]), 70), `${dashes}END OPENSSH ${WORDS}${dashes}`].join("\n");
const KEYS = {
  "RSA, PKCS#8": pemOf("rsa", { modulusLength: 2048 }, "pkcs8"),
  "RSA, PKCS#1": pemOf("rsa", { modulusLength: 2048 }, "pkcs1"),
  "RSA of 3072 bits, PKCS#1": pemOf("rsa", { modulusLength: 3072 }, "pkcs1"),
  "EC, PKCS#8": pemOf("ec", { namedCurve: "P-256" }, "pkcs8"),
  "EC, SEC1": pemOf("ec", { namedCurve: "P-256" }, "sec1"),
  "EC of 384 bits, SEC1": pemOf("ec", { namedCurve: "secp384r1" }, "sec1"),
  "Ed25519": pemOf("ed25519", {}, "pkcs8"),
  OpenSSH: openssh(),
};
const cut = (text) => redactSecrets(text, [], Number.POSITIVE_INFINITY);
/** Fails when `shown` holds 16 characters in a row of a line of `pem`'s body. */
const showsNone = (shown, pem, name) => {
  const flat = shown.replaceAll("\\/", "/");
  for (const line of pem.split("\n").slice(1, -1)) {
    for (let at = 0; at + 16 <= line.length; at++) assert.ok(!flat.includes(line.slice(at, at + 16)), `${name}: shows ${at} of a line in ${shown.slice(0, 400)}`);
  }
};
const LAYOUTS = {
  "as they are": (lines) => lines.join("\n"),
  "CRLF line ends": (lines) => lines.join("\r\n"),
  "a JSON string": (lines) => JSON.stringify({ stdout: lines.join("\n"), code: 0 }),
  "a JSON string in a JSON string": (lines) => JSON.stringify({ out: JSON.stringify({ stdout: lines.join("\n") }) }),
  "a JSON string, its slashes escaped": (lines) => JSON.stringify({ stdout: lines.join("\n") }).replaceAll("/", "\\/"),
  "numbered, an arrow": (lines) => lines.map((line, i) => `${String(i + 97).padStart(6)}→${line}`).join("\n"),
  "numbered, a tab": (lines) => lines.map((line, i) => `${String(i + 7).padStart(6)}\t${line}`).join("\n"),
  "a search's path and number": (lines) => lines.map((line, i) => `conf/site.pem:${i + 8}:${line}`).join("\n"),
  "a diff's removed lines": (lines) => lines.map((line) => `-${line}`).join("\n"),
  "a diff's added lines": (lines) => lines.map((line) => `+${line}`).join("\n"),
  "a quote's sign": (lines) => lines.map((line) => `> ${line}`).join("\n"),
  "indented": (lines) => lines.map((line) => `    ${line}`).join("\n"),
  "string literals": (lines) => lines.map((line) => `  "${line}\\n" +`).join("\n"),
  "numbered, in a JSON string": (lines) => JSON.stringify({ content: lines.map((line, i) => `${String(i + 7).padStart(6)}→${line}`).join("\n") }),
  "numbered with no blanks before, in a JSON string": (lines) => JSON.stringify({ content: lines.map((line, i) => `${i + 7}\t${line}`).join("\n") }),
  "numbered, in a JSON string of ASCII alone": (lines) => JSON.stringify({ content: lines.map((line, i) => `${String(i + 7).padStart(6)}→${line}`).join("\n") }).replaceAll("→", "\\u2192"),
  "a search's path and number, in a JSON string": (lines) => JSON.stringify({ content: lines.map((line, i) => `conf/site.pem-${i + 8}-${line}`).join("\n") }),
  "a log's own words before each, in a JSON string": (lines) => JSON.stringify({ log: lines.map((line) => `web-1  | ${line}`).join("\n") }),
  "a log's time before each": (lines) => lines.map((line, i) => `2026-01-01T00:00:${String(i).padStart(2, "0")}.5Z ${line}`).join("\n"),
  "string literals, numbered": (lines) => lines.map((line, i) => `${String(i + 97).padStart(6)}→${i ? "  " : "const pem = "}"${line}\\n" +`).join("\n"),
};

for (const [layout, write] of Object.entries(LAYOUTS)) {
  test(`a private key's last lines with no BEGIN line show none of its body, its END line stays: ${layout}`, () => {
    for (const [name, pem] of Object.entries(KEYS)) {
      const lines = pem.split("\n");
      for (let from = 1; from < lines.length - 1; from++) {
        const text = `earlier output\n${write(lines.slice(from))}\nthe rest stays.\n`;
        const shown = cut(text);
        showsNone(shown, pem, `${name}, from line ${from}`);
        assert.ok(shown.includes(lines.at(-1)) && shown.startsWith("earlier output\n") && shown.endsWith("the rest stays.\n"), `${name}, from line ${from}: ${shown}`);
      }
    }
  });
  test(`a private key's first lines with no BEGIN and no END line show none of its body: ${layout}`, () => {
    for (const [name, pem] of Object.entries(KEYS)) {
      const body = pem.split("\n").slice(1, -1);
      for (let to = 1; to <= body.length; to++) {
        const shown = cut(`earlier output\n${write(body.slice(0, to))}\nthe rest stays.\n`);
        showsNone(shown, pem, `${name}, ${to} lines`);
        assert.ok(shown.startsWith("earlier output\n") && shown.endsWith("the rest stays.\n"), `${name}, ${to} lines: ${shown}`);
      }
    }
  });
}

for (const [which, at] of [["a middle line", 1], ["the last line", 3]]) {
  test(`a private key's line is read to its last character, a "+" after a "/" too: ${which}`, () => {
    const lines = ["Q2Fz", "b3Nh", "bGFt", "cGVu"].map((four) => four.repeat(16));
    lines[at] = `${lines[at].slice(0, -2)}/+`;
    const end = `${dashes}END ${WORDS}${dashes}`;
    assert.equal(cut(`earlier output\n${[...lines, end].join("\n")}\nthe rest stays.\n`), `earlier output\n[redacted]\n${end}\nthe rest stays.\n`);
    for (const [layout, write] of Object.entries(LAYOUTS)) showsNone(cut(`${write([...lines, end])}\n`), [dashes, ...lines, end].join("\n"), layout);
  });
}

test("a private key cut at any character of its body shows none of what is left", () => {
  for (const [name, pem] of Object.entries(KEYS)) {
    const from = pem.indexOf("\n") + 1;
    for (let at = from; at < pem.length - 60; at += pem.length > 700 ? 7 : 1) showsNone(cut(pem.slice(at)), pem, `${name}, cut at ${at}`);
  }
});

test("a private key kept as one line, its armor gone, is cut whole, and what stands beside it stays", () => {
  for (const [name, pem] of Object.entries(KEYS)) {
    const line = pem.split("\n").slice(1, -1).join("");
    assert.equal(cut(`APP_KEY=${line}\nPORT=3000\n`), "APP_KEY=[redacted]\nPORT=3000\n", name);
    assert.equal(cut(JSON.stringify({ key: line, port: 3000 })), '{"key":"[redacted]","port":3000}', name);
  }
});

test("a private key's lines with no BEGIN line, across the edge of an answer's pieces, show none of its body", () => {
  for (const name of ["RSA, PKCS#8", "OpenSSH", "Ed25519"]) {
    const lines = KEYS[name].split("\n");
    const size = KEYS[name].length;
    for (let before = 8192 - size - 80; before < 8300; before += 97) {
      const words = "some words of output ".repeat(500).slice(0, before);
      for (const [part, kept] of [["last", lines.slice(1)], ["last but the first", lines.slice(2)], ["first", lines.slice(1, -1)]]) {
        const shown = redactedAnswer(`${words}\n${kept.join("\n")}\nthe rest stays.\n`, []);
        showsNone(shown, KEYS[name], `${name}, ${part} lines after ${before} characters`);
        assert.ok(shown.endsWith("the rest stays.\n"), `${name}, ${part} lines after ${before} characters: ${shown.slice(-200)}`);
      }
    }
  }
});

test("an export and a shared page cut a private key's lines with no BEGIN line too", async () => {
  for (const [name, pem] of Object.entries(KEYS)) {
    const lines = pem.split("\n");
    for (const kept of [lines.slice(2), lines.slice(1), lines.slice(1, -1)]) {
      if (kept.length < 2 && kept[0].startsWith(dashes)) continue;
      const { text } = await scrub(`$ tail key.pem\n${kept.join("\n")}\nthe rest stays.\n`, { mode: "cut" });
      showsNone(text, pem, name);
      assert.ok(text.startsWith("$ tail key.pem\n") && text.endsWith("the rest stays.\n"), `${name}: ${text}`);
    }
  }
});

test("what is no private key stays: a public key, a certificate's lines, an image, the END line alone, code that names it (control)", () => {
  const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const open = publicKey.export({ type: "spki", format: "pem" });
  const openLines = open.trim().split("\n").slice(1, -1);
  // A certificate starts with the lengths of two sequences and a version.
  const certificate = wrapped(Buffer.concat([Buffer.from("308203733082025ba003020102021", "hex"), randomBytes(700)]), 64);
  const end = `${dashes}END ${WORDS}${dashes}`;
  for (const text of [
    open,
    openLines.join("\n"),
    openLines.join(""),
    certificate.join("\n"),
    `${dashes}BEGIN CERTIFICATE${dashes}\n${certificate.join("\n")}\n${dashes}END CERTIFICATE${dashes}\n`,
    `${certificate.slice(4).join("\n")}\n${dashes}END CERTIFICATE${dashes}\n`,
    `data:image/png;base64,${randomBytes(6000).toString("base64")}`,
    `$ tail -n 1 key.pem\n${end}\n`,
    `if (!text.includes("${end}")) return;\n`,
    `const value =\n  text.indexOf("${end}");\n`,
    `see the last line of /etc/ssl/private/server.pem:\n${end}\n`,
  ]) assert.equal(cut(text), text, text.slice(0, 120));
});

test("a line of words right after or right before a private key's lines stays (control)", () => {
  for (const [name, pem] of Object.entries(KEYS)) {
    const lines = pem.split("\n");
    const words = "internationalization enabled";
    assert.ok(cut(`${lines.slice(1, -1).join("\n")}\n${words}\n`).endsWith(`\n${words}\n`), name);
    assert.ok(cut(`Loading internationalization\n${lines.slice(1).join("\n")}\n`).startsWith("Loading internationalization\n"), name);
  }
});

test("texts made of END lines, body lines and a key's first bytes are read in linear time", (t) => {
  const end = `${dashes}END ${WORDS}${dashes}`;
  const line = "Q2Fz/b3+Lm9pWx7R".repeat(4);
  const starts = ["b3BlbnNzaC1rZXktdjE", "IBADANBgkqhkiG9w0BAQEFAASC", "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC", "IBAAKCAQEA", "MHcCAQEEI"];
  for (const [name, unit] of [["END lines", `${end}\n`], ["END lines glued", end], ["a body line and an END line", `${line}\n${end}\n`], ["body lines", `${line}\n`], ["escaped body lines", `${line}\\n`],
    ["short END starts", "-----END"], ["backslashes", "\\"], ["escapes", "\\n"], ...starts.flatMap((start) => [[`${start.slice(0, 12)} glued`, start], [`${start.slice(0, 12)} on lines`, `${start}\n`]])]) {
    for (const text of [unit.repeat(Math.ceil(262_144 / unit.length)), `${unit.repeat(Math.ceil(262_144 / unit.length))}\n${end}`]) {
      scanned.chars = 0;
      redactedAnswer(text, []);
      const per = scanned.chars / text.length;
      t.diagnostic(`${name}: ${per.toFixed(1)} characters visited per character`);
      assert.ok(per <= 128, `${name}: ${per.toFixed(1)} characters visited per character`);
    }
  }
});
